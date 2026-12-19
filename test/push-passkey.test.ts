import { beforeEach, describe, expect, it } from "vitest";
import { handle, type AppDeps, type Env } from "../src/app";
import { b64uDecode, b64uEncode, buf, concat, utf8 } from "../src/b64";
import { decodeCbor } from "../src/cbor";
import type { Db } from "../src/db";
import { derToRaw } from "../src/passkey";
import { createPairingToken } from "../src/session";
import { encryptPayload, toPushMessage, validSubscription } from "../src/webpush";
import * as F from "./helpers";

const ORIGIN = "https://pw.test";
const RP_ID = "pw.test";

// ---------- tiny CBOR encoder (test-only) ----------
type C = number | string | Uint8Array | Map<number | string, C> | C[];
function head(major: number, n: number): Uint8Array {
  if (n < 24) return new Uint8Array([(major << 5) | n]);
  if (n < 256) return new Uint8Array([(major << 5) | 24, n]);
  return new Uint8Array([(major << 5) | 25, n >> 8, n & 255]);
}
function cbor(v: C): Uint8Array {
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") { const b = utf8(v); return concat(head(3, b.length), b); }
  if (v instanceof Uint8Array) return concat(head(2, v.length), v);
  if (Array.isArray(v)) return concat(head(4, v.length), ...v.map(cbor));
  return concat(head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)]));
}

const sha256 = async (b: Uint8Array): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest("SHA-256", buf(b)));
function rawToDer(raw: Uint8Array): Uint8Array {
  const int = (x: Uint8Array) => { let i = 0; while (i < x.length - 1 && x[i] === 0) i++; let v: Uint8Array = x.slice(i); if (v[0]! & 0x80) v = concat(new Uint8Array([0]), v); return concat(new Uint8Array([2, v.length]), v); };
  const body = concat(int(raw.slice(0, 32)), int(raw.slice(32)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

/** A software "Face ID" authenticator: what Safari + the Secure Enclave produce, minus the hardware. */
class FakeAuthenticator {
  credId = crypto.getRandomValues(new Uint8Array(16));
  keys!: CryptoKeyPair;
  counter = 0;
  async init() { this.keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair; return this; }
  async register(challenge: string, origin = ORIGIN, flags = 0x45) {
    const jwk = await crypto.subtle.exportKey("jwk", this.keys.publicKey) as JsonWebKey;
    const cose = cbor(new Map<number, C>([[1, 2], [3, -7], [-1, 1], [-2, b64uDecode(jwk.x!)], [-3, b64uDecode(jwk.y!)]]));
    const authData = concat(await sha256(utf8(RP_ID)), new Uint8Array([flags, 0, 0, 0, 0]), new Uint8Array(16),
      new Uint8Array([0, this.credId.length]), this.credId, cose);
    const att = cbor(new Map<string, C>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
    const cd = utf8(JSON.stringify({ type: "webauthn.create", challenge, origin }));
    return { id: b64uEncode(this.credId), rawId: b64uEncode(this.credId), type: "public-key", response: { clientDataJSON: b64uEncode(cd), attestationObject: b64uEncode(att) } };
  }
  async login(challenge: string, origin = ORIGIN, flags = 0x05) {
    const authData = concat(await sha256(utf8(RP_ID)), new Uint8Array([flags]), new Uint8Array([0, 0, 0, this.counter]));
    const cd = utf8(JSON.stringify({ type: "webauthn.get", challenge, origin }));
    const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.keys.privateKey, buf(concat(authData, await sha256(cd)))));
    return { id: b64uEncode(this.credId), rawId: b64uEncode(this.credId), type: "public-key",
      response: { clientDataJSON: b64uEncode(cd), authenticatorData: b64uEncode(authData), signature: b64uEncode(rawToDer(raw)), userHandle: null } };
  }
}

/** A phone's push subscription, able to decrypt what the server sends (RFC 8291 receiver side). */
class FakeDevice {
  keys!: CryptoKeyPair; p256dh!: string; auth = b64uEncode(crypto.getRandomValues(new Uint8Array(16)));
  endpoint = `https://web.push.apple.com/QF${Math.random().toString(36).slice(2)}`;
  async init() {
    this.keys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
    this.p256dh = b64uEncode(new Uint8Array(await crypto.subtle.exportKey("raw", this.keys.publicKey) as ArrayBuffer));
    return this;
  }
  json() { return { endpoint: this.endpoint, keys: { p256dh: this.p256dh, auth: this.auth } }; }
  async decrypt(body: Uint8Array): Promise<Record<string, unknown>> {
    const salt = body.slice(0, 16), idlen = body[20]!, asPublic = body.slice(21, 21 + idlen), ct = body.slice(21 + idlen);
    const hmac = async (k: Uint8Array, d: Uint8Array) => new Uint8Array(await crypto.subtle.sign("HMAC",
      await crypto.subtle.importKey("raw", buf(k), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), buf(d)));
    const asKey = await crypto.subtle.importKey("raw", buf(asPublic), { name: "ECDH", namedCurve: "P-256" }, false, []);
    const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey } as never, this.keys.privateKey, 256));
    const uaPublic = b64uDecode(this.p256dh);
    const ikm = await hmac(await hmac(b64uDecode(this.auth), secret), concat(utf8("WebPush: info\0"), uaPublic, asPublic, new Uint8Array([1])));
    const prk = await hmac(salt, ikm);
    const cek = (await hmac(prk, concat(utf8("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
    const nonce = (await hmac(prk, concat(utf8("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);
    const pt = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf(nonce) },
      await crypto.subtle.importKey("raw", buf(cek), "AES-GCM", false, ["decrypt"]), buf(ct)));
    expect(pt.at(-1)).toBe(2); // last-record delimiter
    return JSON.parse(new TextDecoder().decode(pt.slice(0, -1)));
  }
}

async function vapidKeys() {
  const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", k.privateKey) as JsonWebKey;
  const pub = b64uEncode(new Uint8Array(await crypto.subtle.exportKey("raw", k.publicKey) as ArrayBuffer));
  return { pub, priv: jwk.d!, verifyKey: k.publicKey };
}

let db: Db, d: AppDeps, now: Date, pushes: Array<{ url: string; headers: Headers; body: Uint8Array }>, pushStatus: number, vapid: Awaited<ReturnType<typeof vapidKeys>>;
beforeEach(async () => {
  db = F.makeDb(); now = new Date("2026-12-20T06:00:00Z"); pushes = []; pushStatus = 201;
  vapid = await vapidKeys();
  const env: Env = { SMS_INGEST_TOKEN: "sms-token-0123456789abcdef", GMAIL_HMAC_SECRET: "gmail-hmac-0123456789abcdef", API_TOKEN: "api-token-0123456789abcdef",
    VAPID_PUBLIC_KEY: vapid.pub, VAPID_PRIVATE_KEY: vapid.priv, VAPID_SUBJECT: ORIGIN };
  const fetchFn = (async (u: string, init?: RequestInit) => {
    pushes.push({ url: String(u), headers: new Headers(init?.headers), body: init?.body as Uint8Array });
    return new Response(null, { status: pushStatus });
  }) as unknown as typeof fetch;
  d = { db, env, fetchFn, now: () => now, newId: F.seqId };
});

const post = (path: string, json: unknown, cookie?: string, origin = ORIGIN) => handle(new Request(`${origin}${path}`, {
  method: "POST", body: JSON.stringify(json),
  headers: { "content-type": "application/json", "x-pw": "1", "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X)", ...(cookie ? { cookie } : {}) },
}), d);
const get = (path: string, cookie?: string) => handle(new Request(`${ORIGIN}${path}`, { headers: cookie ? { cookie } : {} }), d);
const cookieOf = (r: Response) => r.headers.get("set-cookie")!.split(";")[0]!;

async function pairNewPhone(): Promise<{ auth: FakeAuthenticator; cookie: string }> {
  const t = await createPairingToken(db, now, 60);
  if (!t.ok) throw new Error("rate limited");
  const opts = await (await post("/auth/passkey/register/options", { token: t.token })).json() as { challenge: string; user: { id: string }; authenticatorSelection: { userVerification: string } };
  expect(opts.authenticatorSelection.userVerification).toBe("required");
  const auth = await new FakeAuthenticator().init();
  const r = await post("/auth/passkey/register/verify", { token: t.token, credential: await auth.register(opts.challenge) });
  expect(r.status).toBe(200);
  return { auth, cookie: cookieOf(r) };
}

describe("Face ID sign-in (passkeys)", () => {
  it("pairs with the one-time setup link, signs in, and the link can't be reused", async () => {
    const t = await createPairingToken(db, now, 60);
    if (!t.ok) throw new Error();
    const opts = await (await post("/auth/passkey/register/options", { token: t.token })).json() as { challenge: string };
    const auth = await new FakeAuthenticator().init();
    const r = await post("/auth/passkey/register/verify", { token: t.token, credential: await auth.register(opts.challenge) });
    expect(r.status).toBe(200);
    expect(r.headers.get("set-cookie")).toMatch(/pw_session=[0-9a-f]{64}; Path=\/; HttpOnly; Secure; SameSite=Strict/);
    expect((await get("/api/summary", cookieOf(r))).status).toBe(200);
    expect(await db.first("SELECT name, alg FROM passkeys")).toEqual({ name: "iPhone", alg: -7 });
    // Same link again: refused.
    expect((await post("/auth/passkey/register/options", { token: t.token })).status).toBe(401);
  });

  it("refuses to add a passkey without a setup link or a signed-in session", async () => {
    expect((await post("/auth/passkey/register/options", {})).status).toBe(401);
    expect((await post("/auth/passkey/register/options", { token: "a".repeat(64) })).status).toBe(401);
    expect((await post("/auth/passkey/register/verify", { token: "", credential: {} })).status).toBe(401);
  });

  it("signs in with Face ID; rejects a replayed challenge, a wrong site and a forged signature", async () => {
    const { auth } = await pairNewPhone();
    const o1 = await (await post("/auth/passkey/login/options", {})).json() as { challenge: string; rpId: string };
    expect(o1.rpId).toBe(RP_ID);
    const cred = await auth.login(o1.challenge);
    const ok = await post("/auth/passkey/login/verify", cred);
    expect(ok.status).toBe(200);
    expect((await get("/api/summary", cookieOf(ok))).status).toBe(200);
    expect((await post("/auth/passkey/login/verify", cred)).status).toBe(401); // replay

    const o2 = await (await post("/auth/passkey/login/options", {})).json() as { challenge: string };
    expect((await post("/auth/passkey/login/verify", await auth.login(o2.challenge, "https://evil.test"))).status).toBe(401);

    const o3 = await (await post("/auth/passkey/login/options", {})).json() as { challenge: string };
    const forged = await auth.login(o3.challenge);
    const other = await new FakeAuthenticator().init(); other.credId = auth.credId;
    forged.response.signature = (await other.login(o3.challenge)).response.signature;
    expect((await post("/auth/passkey/login/verify", forged)).status).toBe(401);

    const o4 = await (await post("/auth/passkey/login/options", {})).json() as { challenge: string };
    expect((await post("/auth/passkey/login/verify", await auth.login(o4.challenge, ORIGIN, 0x01))).status).toBe(401); // no Face ID (UV)
  });

  it("adds a second device from a signed-in dashboard, and a revoked passkey can't sign in", async () => {
    const { auth, cookie } = await pairNewPhone();
    const link = await (await post("/api/pair", {}, cookie)).json() as { url: string };
    expect(link.url).toMatch(/^https:\/\/pw\.test\/#\/pair\?t=[0-9a-f]{64}$/);
    const opts = await (await post("/auth/passkey/register/options", {}, cookie)).json() as { challenge: string; excludeCredentials: Array<{ id: string }> };
    expect(opts.excludeCredentials.map((x) => x.id)).toEqual([b64uEncode(auth.credId)]);
    const ipad = await new FakeAuthenticator().init();
    expect((await post("/auth/passkey/register/verify", { credential: await ipad.register(opts.challenge) }, cookie)).status).toBe(200);
    const devices = await (await get("/api/devices", cookie)).json() as { passkeys: Array<{ id: string }> };
    expect(devices.passkeys).toHaveLength(2);
    expect((await post("/api/passkeys/revoke", { id: b64uEncode(ipad.credId) }, cookie)).status).toBe(200);
    const o = await (await post("/auth/passkey/login/options", {})).json() as { challenge: string };
    expect((await post("/auth/passkey/login/verify", await ipad.login(o.challenge))).status).toBe(401);
  });

  it("caps open challenges so the endpoint can't be used to fill the database", async () => {
    await pairNewPhone();
    let last = 200;
    for (let i = 0; i < 31; i++) last = (await post("/auth/passkey/login/options", {})).status;
    expect(last).toBe(429);
  });

  it("decodes DER signatures with and without leading zero bytes", () => {
    const raw = new Uint8Array(64); raw[0] = 0x80; raw[32] = 0x01; raw[63] = 7;
    expect(derToRaw(rawToDer(raw))).toEqual(raw);
    const small = new Uint8Array(64); small[31] = 5; small[63] = 9;
    expect(derToRaw(rawToDer(small))).toEqual(small);
  });
});

describe("iPhone notifications (Web Push)", () => {
  it("validates subscriptions", async () => {
    const dev = await new FakeDevice().init();
    expect(validSubscription({ endpoint: dev.endpoint, p256dh: dev.p256dh, auth: dev.auth })).toBe(true);
    expect(validSubscription({ endpoint: "http://insecure.test/x", p256dh: dev.p256dh, auth: dev.auth })).toBe(false);
    expect(validSubscription({ endpoint: dev.endpoint, p256dh: "short", auth: dev.auth })).toBe(false);
  });

  it("encrypts so that only the phone can read it (RFC 8291 round trip)", async () => {
    const dev = await new FakeDevice().init();
    const body = await encryptPayload({ endpoint: dev.endpoint, p256dh: dev.p256dh, auth: dev.auth }, utf8(JSON.stringify({ hello: "₹1,234" })));
    expect(await dev.decrypt(body)).toEqual({ hello: "₹1,234" });
  });

  it("subscribes a phone and sends a signed, encrypted test notification", async () => {
    const { cookie } = await pairNewPhone();
    const key = await (await get("/api/push/key", cookie)).json() as { publicKey: string };
    expect(key.publicKey).toBe(vapid.pub);
    const dev = await new FakeDevice().init();
    expect((await post("/api/push/subscribe", dev.json(), cookie)).status).toBe(200);
    const r = await post("/api/push/test", {}, cookie);
    expect(r.status).toBe(200);
    const p = pushes.at(-1)!;
    expect(p.url).toBe(dev.endpoint);
    expect(p.headers.get("content-encoding")).toBe("aes128gcm");
    expect(p.headers.get("urgency")).toBe("high");
    // VAPID: JWT signed by our key, for Apple's origin.
    const m = /^vapid t=([^,]+), k=(.+)$/.exec(p.headers.get("authorization")!)!;
    expect(m[2]).toBe(vapid.pub);
    const [h, c, s] = m[1]!.split(".");
    const claims = JSON.parse(new TextDecoder().decode(b64uDecode(c!)));
    expect(claims.aud).toBe("https://web.push.apple.com");
    expect(claims.sub).toBe(ORIGIN);
    expect(claims.exp - now.getTime() / 1000).toBeLessThanOrEqual(3600);
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, vapid.verifyKey, buf(b64uDecode(s!)), buf(utf8(`${h}.${c}`)))).toBe(true);
    const msg = await dev.decrypt(new Uint8Array(p.body));
    expect(msg).toMatchObject({ title: "✅ Notifications work", url: "#/more", loud: true });
  });

  it("sends a payment alert to the phone with no Telegram configured, opening that payment", async () => {
    const { cookie } = await pairNewPhone();
    const dev = await new FakeDevice().init();
    await post("/api/push/subscribe", dev.json(), cookie);
    const r = await handle(new Request(`${ORIGIN}/v1/ingest/sms`, { method: "POST", headers: { authorization: "Bearer sms-token-0123456789abcdef", "content-type": "application/json" },
      body: JSON.stringify({ sender: "JD-SBIUPI", text: F.sbiDebit("450.00", "ZOMATO", "634512345678", "20Dec26"), received_at: now.toISOString() }) }), d);
    expect(r.status).toBe(200);
    const msg = await dev.decrypt(new Uint8Array(pushes.at(-1)!.body));
    expect(String(msg.title)).toContain("₹450");
    expect(String(msg.url)).toMatch(/^#\/txn\?id=/);
    expect(await db.first("SELECT status FROM notification_events WHERE kind='txn_alert'")).toEqual({ status: "sent" });
  });

  it("forgets a phone that unsubscribed (410) and reports alerts as undelivered", async () => {
    const { cookie } = await pairNewPhone();
    const dev = await new FakeDevice().init();
    await post("/api/push/subscribe", dev.json(), cookie);
    pushStatus = 410;
    expect((await post("/api/push/test", {}, cookie)).status).toBe(502);
    expect(await db.first("SELECT COUNT(*) AS n FROM push_subscriptions")).toEqual({ n: 0 });
    // With no device at all the alert is kept as 'skipped' (visible in the dashboard), not retried forever.
    now = new Date(now.getTime() + 1000);
    const r = await (await post("/api/push/test", {}, cookie)).json() as { status: string };
    expect(r.status).toBe("skipped");
  });

  it("turns chat-style alert text into a notification title and body", () => {
    expect(toPushMessage("🔴 ₹500 · Swiggy (Food)\nCycle spend: ₹1,60,000 / ₹1,50,000\n⚠️ Possible duplicate — check /review.", "loud", "#/review"))
      .toEqual({ title: "🔴 ₹500 · Swiggy (Food)", body: "Cycle spend: ₹1,60,000 / ₹1,50,000\n⚠️ Possible duplicate — check Review.", url: "#/review", tag: undefined, loud: true });
    expect(toPushMessage("Statement received. /dashboard", "quiet", "#/more").body).toBe("Statement received.");
  });

  it("parses CBOR the way WebAuthn uses it", () => {
    const v = decodeCbor(cbor(new Map<string, C>([["a", -7], ["b", new Uint8Array([1, 2])], ["c", [1, "x"]]]))).value as Map<string, unknown>;
    expect(v.get("a")).toBe(-7);
    expect(v.get("b")).toEqual(new Uint8Array([1, 2]));
    expect(v.get("c")).toEqual([1, "x"]);
  });
});
