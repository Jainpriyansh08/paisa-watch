const enc = new TextEncoder();

/** Constant-time comparison of two strings (avoid leaking token prefixes via timing). */
export function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export function bearerOk(req: Request, expected: string | undefined): boolean {
  if (!expected || expected.length < 24) return false; // refuse to run with a missing/weak secret
  const h = req.headers.get("authorization") ?? "";
  return h.startsWith("Bearer ") && safeEqual(h.slice(7), expected);
}

export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Signature = hex(HMAC-SHA256(secret, `${timestamp}.${body}`)); timestamp in unix seconds, ±5 minutes. */
export async function verifySigned(secret: string | undefined, timestamp: string | null, signature: string | null, body: string, nowMs: number): Promise<boolean> {
  if (!secret || secret.length < 24 || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowMs / 1000 - ts) > 300) return false;
  return safeEqual(await hmacHex(secret, `${timestamp}.${body}`), signature.toLowerCase());
}

export async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}
