/**
 * Face ID / Touch ID sign-in with passkeys (WebAuthn), verified server-side with WebCrypto.
 * Single owner: any registered passkey signs in. The first passkey needs a one-time pairing link
 * (printed by `npm run setup` / `npm run pair`); more devices can be added from a signed-in dashboard.
 * Attestation is not requested ("none"): we trust the pairing link, not the authenticator's maker.
 */
import { b64uDecode, b64uEncode, buf, concat, equalBytes, utf8 } from "./b64";
import { decodeCbor, type Cbor } from "./cbor";
import type { Db } from "./db";

const CHALLENGE_MINUTES = 5;
export const USER_ID = b64uEncode(utf8("paisa-watch-owner")); // stable: one account
const ALGS = [-7, -257]; // ES256 (Apple, Google), RS256 (Windows Hello)

export interface Rp { id: string; origin: string }
export function rpFor(url: URL): Rp { return { id: url.hostname, origin: url.origin }; }

async function sha256(b: Uint8Array): Promise<Uint8Array> { return new Uint8Array(await crypto.subtle.digest("SHA-256", buf(b))); }

/** null = too many open challenges (someone is hammering the sign-in endpoint). */
async function newChallenge(db: Db, kind: "register" | "login", now: Date): Promise<string | null> {
  await db.run("DELETE FROM webauthn_challenges WHERE expires_at < ?", now.toISOString());
  const open = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM webauthn_challenges WHERE used_at IS NULL");
  if ((open?.n ?? 0) >= 30) return null;
  const c = b64uEncode(crypto.getRandomValues(new Uint8Array(32)));
  await db.run("INSERT INTO webauthn_challenges (challenge, kind, created_at, expires_at) VALUES (?,?,?,?)",
    c, kind, now.toISOString(), new Date(now.getTime() + CHALLENGE_MINUTES * 60_000).toISOString());
  return c;
}

async function useChallenge(db: Db, challenge: string, kind: "register" | "login", now: Date): Promise<boolean> {
  const nowIso = now.toISOString();
  const r = await db.run("UPDATE webauthn_challenges SET used_at = ? WHERE challenge = ? AND kind = ? AND used_at IS NULL AND expires_at > ?",
    nowIso, challenge, kind, nowIso);
  return r.changes === 1;
}

export async function registrationOptions(db: Db, rp: Rp, now: Date) {
  const challenge = await newChallenge(db, "register", now);
  if (!challenge) return null;
  const existing = await db.all<{ id: string }>("SELECT id FROM passkeys WHERE revoked_at IS NULL");
  return {
    challenge,
    rp: { id: rp.id, name: "Paisa Watch" },
    user: { id: USER_ID, name: "Paisa Watch", displayName: "Paisa Watch" },
    pubKeyCredParams: ALGS.map((alg) => ({ type: "public-key", alg })),
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
    attestation: "none",
    excludeCredentials: existing.map((e) => ({ type: "public-key", id: e.id })),
    timeout: 120_000,
  };
}

export async function loginOptions(db: Db, rp: Rp, now: Date) {
  const challenge = await newChallenge(db, "login", now);
  if (!challenge) return null;
  return { challenge, rpId: rp.id, userVerification: "required", allowCredentials: [], timeout: 120_000 };
}

interface ClientData { type: string; challenge: string; origin: string; crossOrigin?: boolean }
function parseClientData(b64: string): { raw: Uint8Array; data: ClientData } {
  const raw = b64uDecode(b64);
  const data = JSON.parse(new TextDecoder().decode(raw)) as ClientData;
  return { raw, data };
}

interface AuthData { rpIdHash: Uint8Array; flags: number; signCount: number; credId?: Uint8Array; cose?: Map<number | string, Cbor> }
export function parseAuthData(ad: Uint8Array): AuthData {
  if (ad.length < 37) throw new Error("authenticator data too short");
  const view = new DataView(ad.buffer, ad.byteOffset, ad.byteLength);
  const out: AuthData = { rpIdHash: ad.slice(0, 32), flags: ad[32]!, signCount: view.getUint32(33) };
  if (out.flags & 0x40) {
    if (ad.length < 55) throw new Error("attested credential data too short");
    const n = view.getUint16(53);
    out.credId = ad.slice(55, 55 + n);
    const { value } = decodeCbor(ad, 55 + n);
    if (!(value instanceof Map)) throw new Error("bad credential public key");
    out.cose = value;
  }
  return out;
}

/** COSE public key → JWK. Only the algorithms we offered are accepted. */
export function coseToJwk(cose: Map<number | string, Cbor>): { jwk: JsonWebKey; alg: number } {
  const kty = cose.get(1), alg = cose.get(3);
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) {
    const x = cose.get(-2), y = cose.get(-3);
    if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) throw new Error("bad EC key");
    return { jwk: { kty: "EC", crv: "P-256", x: b64uEncode(x), y: b64uEncode(y) }, alg };
  }
  if (kty === 3 && alg === -257) {
    const n = cose.get(-1), e = cose.get(-2);
    if (!(n instanceof Uint8Array) || !(e instanceof Uint8Array) || n.length < 256) throw new Error("bad RSA key");
    return { jwk: { kty: "RSA", n: b64uEncode(n), e: b64uEncode(e) }, alg };
  }
  throw new Error("unsupported key type");
}

/** WebAuthn ES256 signatures are DER; WebCrypto wants raw r‖s. */
export function derToRaw(der: Uint8Array): Uint8Array {
  let p = 0;
  const expect = (v: number) => { if (der[p++] !== v) throw new Error("bad DER signature"); };
  expect(0x30);
  if (der[p]! & 0x80) p += 1 + (der[p]! & 0x7f); else p++;
  const int = () => {
    expect(0x02);
    const n = der[p++]!;
    let v = der.slice(p, p + n); p += n;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    if (v.length > 32) throw new Error("bad DER integer");
    const out = new Uint8Array(32); out.set(v, 32 - v.length); return out;
  };
  return concat(int(), int());
}

async function checkCommon(cd: ClientData, type: string, rp: Rp, ad: AuthData): Promise<string | null> {
  if (cd.type !== type) return "wrong ceremony type";
  if (cd.origin !== rp.origin || cd.crossOrigin) return "wrong origin";
  if (!equalBytes(ad.rpIdHash, await sha256(utf8(rp.id)))) return "wrong relying party";
  if (!(ad.flags & 0x01)) return "user not present";
  if (!(ad.flags & 0x04)) return "Face ID / passcode not used";
  return null;
}

export interface RegistrationBody { id: string; response: { clientDataJSON: string; attestationObject: string } }
export type VerifyResult = { ok: true; credentialId: string } | { ok: false; error: string };

/** Verifies a new passkey and stores it. The caller must already have checked the pairing link or session. */
export async function verifyRegistration(db: Db, rp: Rp, body: RegistrationBody, now: Date, name: string | null): Promise<VerifyResult> {
  try {
    const { data: cd } = parseClientData(body.response.clientDataJSON);
    const att = decodeCbor(b64uDecode(body.response.attestationObject)).value;
    if (!(att instanceof Map) || !(att.get("authData") instanceof Uint8Array)) return { ok: false, error: "bad attestation" };
    const ad = parseAuthData(att.get("authData") as Uint8Array);
    const bad = await checkCommon(cd, "webauthn.create", rp, ad);
    if (bad) return { ok: false, error: bad };
    if (!ad.credId || !ad.cose) return { ok: false, error: "no credential in response" };
    if (!(await useChallenge(db, cd.challenge, "register", now))) return { ok: false, error: "challenge expired — try again" };
    const { jwk, alg } = coseToJwk(ad.cose);
    const id = b64uEncode(ad.credId);
    if (id !== body.id) return { ok: false, error: "credential id mismatch" };
    const ins = await db.run(`INSERT INTO passkeys (id, public_key, alg, sign_count, name, created_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(id) DO NOTHING`, id, JSON.stringify(jwk), alg, ad.signCount, (name ?? "").slice(0, 80) || null, now.toISOString());
    if (!ins.changes) return { ok: false, error: "this passkey is already registered" };
    return { ok: true, credentialId: id };
  } catch (e) {
    return { ok: false, error: `couldn't read the passkey (${(e as Error).message})` };
  }
}

export interface LoginBody { id: string; response: { clientDataJSON: string; authenticatorData: string; signature: string } }

export async function verifyLogin(db: Db, rp: Rp, body: LoginBody, now: Date): Promise<VerifyResult> {
  try {
    const row = await db.first<{ id: string; public_key: string; alg: number; sign_count: number }>(
      "SELECT id, public_key, alg, sign_count FROM passkeys WHERE id = ? AND revoked_at IS NULL", String(body.id ?? ""));
    if (!row) return { ok: false, error: "unknown passkey" };
    const { raw: cdRaw, data: cd } = parseClientData(body.response.clientDataJSON);
    const adRaw = b64uDecode(body.response.authenticatorData);
    const ad = parseAuthData(adRaw);
    const bad = await checkCommon(cd, "webauthn.get", rp, ad);
    if (bad) return { ok: false, error: bad };
    const signed = concat(adRaw, await sha256(cdRaw));
    const sig = b64uDecode(body.response.signature);
    const jwk = JSON.parse(row.public_key) as JsonWebKey;
    const valid = row.alg === -7
      ? await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" },
          await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]), buf(derToRaw(sig)), buf(signed))
      : await crypto.subtle.verify("RSASSA-PKCS1-v1_5",
          await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]), buf(sig), buf(signed));
    if (!valid) return { ok: false, error: "signature check failed" };
    // Counters: synced passkeys (iCloud Keychain) always send 0. A counter that goes backwards means a cloned key.
    if (ad.signCount !== 0 && ad.signCount <= row.sign_count) return { ok: false, error: "passkey counter went backwards" };
    if (!(await useChallenge(db, cd.challenge, "login", now))) return { ok: false, error: "challenge expired — try again" };
    await db.run("UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?", ad.signCount, now.toISOString(), row.id);
    return { ok: true, credentialId: row.id };
  } catch (e) {
    return { ok: false, error: `couldn't check the passkey (${(e as Error).message})` };
  }
}
