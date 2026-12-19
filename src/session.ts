import { safeEqual, sha256Hex } from "./auth";
import type { Db } from "./db";

export const SESSION_COOKIE = "pw_session";
const SESSION_DAYS = 30;
const LINK_MINUTES = 10;

function randomToken(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** One-time sign-in token (sent only to the owner's Telegram chat). Max 3 per 10 minutes. */
export async function createLoginToken(db: Db, now: Date): Promise<{ ok: true; token: string } | { ok: false; reason: "rate_limited" }> {
  const recent = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM login_tokens WHERE created_at >= ?", new Date(now.getTime() - LINK_MINUTES * 60_000).toISOString());
  if ((recent?.n ?? 0) >= 3) return { ok: false, reason: "rate_limited" };
  const token = randomToken();
  await db.run("INSERT INTO login_tokens (token_hash, created_at, expires_at) VALUES (?,?,?)",
    await sha256Hex(token), now.toISOString(), new Date(now.getTime() + LINK_MINUTES * 60_000).toISOString());
  return { ok: true, token };
}

/** Marks a one-time token used (single use, unexpired). Shared by Telegram sign-in links and passkey pairing links. */
export async function consumeLoginToken(db: Db, token: string, now: Date): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(token)) return false;
  const nowIso = now.toISOString();
  const claimed = await db.run("UPDATE login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?",
    nowIso, await sha256Hex(token), nowIso);
  return claimed.changes === 1;
}

/** True if the token exists, is unused and unexpired (doesn't consume it). */
export async function loginTokenValid(db: Db, token: string, now: Date): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(token)) return false;
  return !!(await db.first("SELECT 1 AS x FROM login_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?", await sha256Hex(token), now.toISOString()));
}

/** Pairing link for adding a passkey on a new device (created from a signed-in dashboard). */
export async function createPairingToken(db: Db, now: Date, minutes = 15): Promise<{ ok: true; token: string } | { ok: false; reason: "rate_limited" }> {
  const recent = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM login_tokens WHERE created_at >= ?", new Date(now.getTime() - LINK_MINUTES * 60_000).toISOString());
  if ((recent?.n ?? 0) >= 3) return { ok: false, reason: "rate_limited" };
  const token = randomToken();
  await db.run("INSERT INTO login_tokens (token_hash, created_at, expires_at) VALUES (?,?,?)",
    await sha256Hex(token), now.toISOString(), new Date(now.getTime() + minutes * 60_000).toISOString());
  return { ok: true, token };
}

/** Opens a 30-day session. Returns the raw session id for the cookie (only its hash is stored). */
export async function createSession(db: Db, now: Date, userAgent: string | null): Promise<string> {
  const nowIso = now.toISOString();
  const sid = randomToken();
  await db.run("INSERT INTO sessions (id_hash, created_at, expires_at, last_seen_at, user_agent) VALUES (?,?,?,?,?)",
    await sha256Hex(sid), nowIso, new Date(now.getTime() + SESSION_DAYS * 86_400_000).toISOString(), nowIso, (userAgent ?? "").slice(0, 200));
  return sid;
}

/** Consumes a sign-in token and opens a session. */
export async function redeemLoginToken(db: Db, token: string, now: Date, userAgent: string | null): Promise<string | null> {
  if (!(await consumeLoginToken(db, token, now))) return null;
  return createSession(db, now, userAgent);
}

export function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=") || null;
  }
  return null;
}

export async function sessionFor(db: Db, req: Request, now: Date): Promise<{ idHash: string } | null> {
  const sid = readCookie(req, SESSION_COOKIE);
  if (!sid || !/^[0-9a-f]{64}$/.test(sid)) return null;
  const idHash = await sha256Hex(sid);
  const row = await db.first<{ id_hash: string; last_seen_at: string }>(
    "SELECT id_hash, last_seen_at FROM sessions WHERE id_hash = ? AND revoked_at IS NULL AND expires_at > ?", idHash, now.toISOString());
  if (!row || !safeEqual(row.id_hash, idHash)) return null;
  // Touch at most hourly to keep writes (and D1 quota) low.
  if (now.getTime() - Date.parse(row.last_seen_at) > 3600_000) await db.run("UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?", now.toISOString(), idHash);
  return { idHash };
}

export async function revokeSession(db: Db, idHash: string, now: Date): Promise<void> {
  await db.run("UPDATE sessions SET revoked_at = ? WHERE id_hash = ?", now.toISOString(), idHash);
}
export async function revokeAllSessions(db: Db, now: Date): Promise<number> {
  return (await db.run("UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL", now.toISOString())).changes;
}

export function sessionCookie(sid: string): string {
  return `${SESSION_COOKIE}=${sid}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}`;
}
export const clearCookie = `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
