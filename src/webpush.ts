/**
 * Web Push sender (RFC 8030 + RFC 8291 payload encryption + RFC 8292 VAPID), using only WebCrypto.
 * Works with Apple's push service for Home Screen web apps (iOS 16.4+), and with Chrome/Firefox.
 */
import { b64uDecode, b64uEncode, buf, concat, utf8 } from "./b64";
import type { FetchFn } from "./telegram";

export interface PushSubscriptionKeys { endpoint: string; p256dh: string; auth: string }
/** publicKey: base64url uncompressed P-256 point (65 bytes). privateKey: base64url scalar d (32 bytes). */
export interface VapidKeys { publicKey: string; privateKey: string; subject: string }
export interface PushMessage { title: string; body: string; url: string; tag?: string; loud: boolean }
export interface PushResult { ok: boolean; status: number; gone: boolean; error?: string }

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", buf(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, buf(data)));
}

/** Validates a subscription coming from the browser before it is stored. */
export function validSubscription(s: unknown): s is PushSubscriptionKeys {
  const x = s as PushSubscriptionKeys;
  if (!x || typeof x.endpoint !== "string" || typeof x.p256dh !== "string" || typeof x.auth !== "string") return false;
  let u: URL;
  try { u = new URL(x.endpoint); } catch { return false; }
  if (u.protocol !== "https:" || x.endpoint.length > 1000) return false;
  try { return b64uDecode(x.p256dh).length === 65 && b64uDecode(x.auth).length === 16; } catch { return false; }
}

/** RFC 8291 "aes128gcm" encryption of one record. salt/ephemeral key are injectable for tests. */
export async function encryptPayload(sub: PushSubscriptionKeys, plaintext: Uint8Array,
  opts: { salt?: Uint8Array; ephemeral?: CryptoKeyPair } = {}): Promise<Uint8Array> {
  const uaPublic = b64uDecode(sub.p256dh), authSecret = b64uDecode(sub.auth);
  const eph = opts.ephemeral ?? (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey) as ArrayBuffer);
  const uaKey = await crypto.subtle.importKey("raw", buf(uaPublic), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey } as unknown as Parameters<typeof crypto.subtle.deriveBits>[0], eph.privateKey, 256));

  const prkKey = await hmac(authSecret, ecdhSecret);
  const ikm = await hmac(prkKey, concat(utf8("WebPush: info\0"), uaPublic, asPublic, new Uint8Array([1])));
  const salt = opts.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(utf8("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(utf8("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);

  const key = await crypto.subtle.importKey("raw", buf(cek), "AES-GCM", false, ["encrypt"]);
  const padded = concat(plaintext, new Uint8Array([2])); // 0x02 = last (and only) record
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: buf(nonce) }, key, buf(padded)));
  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat(header, ct);
}

/** VAPID JWT (ES256) for the push service's origin, valid one hour. */
export async function vapidJwt(endpoint: string, keys: VapidKeys, now: Date): Promise<string> {
  const pub = b64uDecode(keys.publicKey);
  const jwk: JsonWebKey = { kty: "EC", crv: "P-256", d: keys.privateKey, x: b64uEncode(pub.slice(1, 33)), y: b64uEncode(pub.slice(33, 65)), ext: true };
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = b64uEncode(utf8(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64uEncode(utf8(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now.getTime() / 1000) + 3600, sub: keys.subject })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, buf(utf8(`${head}.${claims}`))));
  return `${head}.${claims}.${b64uEncode(sig)}`;
}

/** Push payloads are capped at 4 KB; keep the text well inside that after encryption overhead. */
export function pushBody(m: PushMessage): Uint8Array {
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  return utf8(JSON.stringify({ title: clip(m.title, 120), body: clip(m.body, 1500), url: m.url, tag: m.tag, loud: m.loud }));
}

export async function sendPush(fetchFn: FetchFn, sub: PushSubscriptionKeys, keys: VapidKeys, m: PushMessage, now: Date): Promise<PushResult> {
  try {
    const body = await encryptPayload(sub, pushBody(m));
    const res = await fetchFn(sub.endpoint, {
      method: "POST",
      headers: {
        authorization: `vapid t=${await vapidJwt(sub.endpoint, keys, now)}, k=${keys.publicKey}`,
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: "86400",
        urgency: m.loud ? "high" : "normal",
      },
      body,
    });
    const ok = res.status >= 200 && res.status < 300;
    return { ok, status: res.status, gone: res.status === 404 || res.status === 410, error: ok ? undefined : `push ${res.status} ${(await res.text().catch(() => "")).slice(0, 120)}` };
  } catch (e) {
    return { ok: false, status: 0, gone: false, error: `push ${String((e as Error)?.message ?? e).slice(0, 120)}` };
  }
}

/** Turns an alert (written for chat) into a notification: first line is the title, the rest the body. */
export function toPushMessage(text: string, level: "quiet" | "loud", url: string, tag?: string): PushMessage {
  const clean = text
    .replace(/\s*\/dashboard\b/g, "")
    .replace(/check \/review/g, "check Review")
    .replace(/(^|\s)\/(review|status|left|limit|bill|cap|replay)\b/g, "$1$2");
  const lines = clean.split("\n").map((l) => l.trim()).filter(Boolean);
  const [title = "Paisa Watch", ...rest] = lines;
  return rest.length ? { title, body: rest.join("\n"), url, tag, loud: level === "loud" } : { title: "Paisa Watch", body: title, url, tag, loud: level === "loud" };
}
