import { investmentSummary } from "./investments";
import type { AppDeps } from "./app";
import { cycleSummary } from "./budget";
import { removeCap, setCap } from "./caps";
import { CATEGORY_MENU } from "./categorise";
import { loadConfig, saveSetting } from "./config";
import { stmt } from "./db";
import { sourceStatuses } from "./health";
import { cancelJob, commitJob, createImport, setImportAccount } from "./importer";
import type { Deps } from "./ingest";
import { addObligation, inferBillKind, setObligationStatus } from "./obligations";
import { fromBase64 } from "./documents";
import { addGoal, goalProgress, parseTargetDate } from "./goals";
import { confirmSelfTransfer, keepReview, mergeReview, replayUnparsed, ruleFromTxn, setCategory, unmerge, voidReview } from "./review";
import {
  clearCookie, consumeLoginToken, createLoginToken, createPairingToken, createSession, loginTokenValid, redeemLoginToken,
  revokeAllSessions, revokeSession, sessionCookie, sessionFor,
} from "./session";
import { loginOptions, registrationOptions, rpFor, verifyLogin, verifyRegistration, type LoginBody, type RegistrationBody } from "./passkey";
import { validSubscription } from "./webpush";
import { notifyDeps, vapidOf } from "./app";
import { notifyOnce } from "./notify";
import { sendTelegram } from "./telegram";
import { istDate } from "./time";

/** Applied to every dashboard response. No inline scripts or styles are ever needed. */
export const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "strict-transport-security": "max-age=31536000",
};

const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...SECURITY_HEADERS, ...extra } });

const html = (body: string, status = 200) => new Response(
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Paisa Watch</title><link rel="stylesheet" href="/app.css"></head><body class="auth-page">${body}</body></html>`,
  { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS } });

const deps = async (d: AppDeps): Promise<Deps> => ({ db: d.db, cfg: await loadConfig(d.db), now: d.now, newId: d.newId });

export async function sendLoginLink(d: AppDeps, origin: string): Promise<"sent" | "rate_limited" | "not_configured" | "failed"> {
  if (!d.env.TELEGRAM_BOT_TOKEN || !d.env.TELEGRAM_CHAT_ID) return "not_configured";
  const t = await createLoginToken(d.db, d.now());
  if (!t.ok) return "rate_limited";
  const r = await sendTelegram(d.fetchFn, d.env.TELEGRAM_BOT_TOKEN, d.env.TELEGRAM_CHAT_ID,
    `🔐 Sign in to Paisa Watch (valid 10 minutes, one use):\n${origin}/auth/link?t=${t.token}\n\nDidn't ask for this? Ignore it — nobody can use it without your Telegram.`, false);
  return r.ok ? "sent" : "failed";
}

function deviceName(ua: string | null): string {
  const u = ua ?? "";
  return /iPhone/.test(u) ? "iPhone" : /iPad/.test(u) ? "iPad" : /Android/.test(u) ? "Android" : /Macintosh/.test(u) ? "Mac" : /Windows/.test(u) ? "Windows" : "Device";
}

function parseIntParam(v: string | null): number | null {
  if (v === null || v === "") return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

/** Dashboard routes. Returns null for paths it doesn't own. */
export async function handleWeb(req: Request, d: AppDeps): Promise<Response | null> {
  const url = new URL(req.url);
  const path = url.pathname;
  const now = d.now();

  // ---- Sign-in ----
  if (path === "/auth/request-link" && req.method === "POST") {
    if (req.headers.get("x-pw") !== "1") return json({ error: "forbidden" }, 403);
    const r = await sendLoginLink(d, url.origin);
    return json({ status: r }, r === "sent" ? 200 : r === "rate_limited" ? 429 : 503);
  }
  if (path === "/auth/link" && req.method === "GET") {
    // A page with a button, not an auto-login: link previewers and scanners that open URLs must not burn the token.
    const t = (url.searchParams.get("t") ?? "").replace(/[^0-9a-f]/g, "").slice(0, 64);
    return html(`<main class="auth"><h1>Paisa Watch</h1><p>Sign in on this device for 30 days?</p>
      <form method="post" action="/auth/link"><input type="hidden" name="t" value="${t}"><button type="submit" class="primary">Sign in</button></form></main>`);
  }
  if (path === "/auth/link" && req.method === "POST") {
    const form = await req.formData().catch(() => null);
    const sid = await redeemLoginToken(d.db, String(form?.get("t") ?? ""), now, req.headers.get("user-agent"));
    if (!sid) return html(`<main class="auth"><h1>Link expired</h1><p>This sign-in link was already used or is older than 10 minutes.</p><p><a href="/">Request a new one</a></p></main>`, 400);
    return new Response(null, { status: 303, headers: { location: "/", "set-cookie": sessionCookie(sid), ...SECURITY_HEADERS } });
  }

  // ---- Face ID / Touch ID (passkeys). The first passkey needs a pairing link; later ones a signed-in session. ----
  if (path.startsWith("/auth/passkey/") && req.method === "POST") {
    if (req.headers.get("x-pw") !== "1") return json({ error: "forbidden" }, 403);
    const rp = rpFor(url);
    const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const ua = req.headers.get("user-agent");
    if (path === "/auth/passkey/register/options" || path === "/auth/passkey/register/verify") {
      const signedIn = !!(await sessionFor(d.db, req, now));
      const token = String(b.token ?? "");
      if (!signedIn && !(await loginTokenValid(d.db, token, now))) {
        return json({ error: "This setup link has expired or was already used. Create a new one with `npm run pair` on your computer." }, 401);
      }
      if (path === "/auth/passkey/register/options") {
        const o = await registrationOptions(d.db, rp, now);
        return o ? json(o) : json({ error: "Too many attempts — wait 5 minutes." }, 429);
      }
      const r = await verifyRegistration(d.db, rp, b.credential as RegistrationBody, now, deviceName(ua));
      if (!r.ok) return json({ error: r.error }, 400);
      if (!signedIn && !(await consumeLoginToken(d.db, token, now))) { // used concurrently by someone else: undo
        await d.db.run("DELETE FROM passkeys WHERE id = ?", r.credentialId);
        return json({ error: "This setup link was just used. Create a new one." }, 401);
      }
      return json({ ok: true }, 200, { "set-cookie": sessionCookie(await createSession(d.db, now, ua)) });
    }
    if (path === "/auth/passkey/login/options") {
      if (!(await d.db.first("SELECT 1 AS x FROM passkeys WHERE revoked_at IS NULL LIMIT 1"))) return json({ error: "no_passkeys" }, 404);
      const o = await loginOptions(d.db, rp, now);
      return o ? json(o) : json({ error: "Too many attempts — wait 5 minutes." }, 429);
    }
    if (path === "/auth/passkey/login/verify") {
      const r = await verifyLogin(d.db, rp, b as unknown as LoginBody, now);
      if (!r.ok) return json({ error: r.error }, 401);
      return json({ ok: true }, 200, { "set-cookie": sessionCookie(await createSession(d.db, now, ua)) });
    }
    return json({ error: "not_found" }, 404);
  }

  if (!path.startsWith("/api/")) return null;

  // ---- Everything under /api needs a session; changes also need the X-PW header (blocks cross-site forms). ----
  const session = await sessionFor(d.db, req, now);
  if (!session) return json({ error: "unauthenticated" }, 401);
  if (req.method !== "GET" && req.headers.get("x-pw") !== "1") return json({ error: "forbidden" }, 403);
  const dp = await deps(d);
  const today = istDate(now);
  const body = async <T>() => (await req.json().catch(() => ({}))) as T;
  let m: RegExpExecArray | null;

  if (path === "/api/logout" && req.method === "POST") {
    await revokeSession(d.db, session.idHash, now);
    return json({ ok: true }, 200, { "set-cookie": clearCookie });
  }
  if (path === "/api/logout-all" && req.method === "POST") {
    const n = await revokeAllSessions(d.db, now);
    return json({ ok: true, revoked: n }, 200, { "set-cookie": clearCookie });
  }

  // ---- Notifications and devices ----
  if (path === "/api/push/key" && req.method === "GET") return json({ publicKey: vapidOf(d.env)?.publicKey ?? null });
  if (path === "/api/push/subscribe" && req.method === "POST") {
    const b = await body<{ endpoint?: string; keys?: { p256dh?: string; auth?: string } }>();
    const sub = { endpoint: b.endpoint, p256dh: b.keys?.p256dh, auth: b.keys?.auth };
    if (!validSubscription(sub)) return json({ error: "bad_subscription" }, 400);
    await d.db.batch([
      stmt(`INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_agent, created_at) VALUES (?,?,?,?,?)
        ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth, failures=0`,
        sub.endpoint, sub.p256dh, sub.auth, deviceName(req.headers.get("user-agent")), now.toISOString()),
      stmt("DELETE FROM push_subscriptions WHERE endpoint NOT IN (SELECT endpoint FROM push_subscriptions ORDER BY created_at DESC LIMIT 10)"),
    ]);
    return json({ ok: true });
  }
  if (path === "/api/push/unsubscribe" && req.method === "POST") {
    const b = await body<{ endpoint?: string }>();
    await d.db.run("DELETE FROM push_subscriptions WHERE endpoint = ?", String(b.endpoint ?? ""));
    return json({ ok: true });
  }
  if (path === "/api/push/test" && req.method === "POST") {
    const r = await notifyOnce(notifyDeps(d), `test:${now.getTime()}`, "test", { level: "loud", url: "#/more",
      text: "✅ Notifications work\nYou'll get a ping like this for payments, and a loud one for every payment once you're over your plan." });
    const err = r === "sent" ? null : (await d.db.first<{ last_error: string | null }>("SELECT last_error FROM notification_events WHERE dedupe_key = ?", `test:${now.getTime()}`))?.last_error;
    return json({ status: r, error: err ?? null }, r === "sent" ? 200 : 502);
  }
  if (path === "/api/replay" && req.method === "POST") {
    // Same as POST /v1/replay, for a signed-in phone: re-reads up to 5 unreadable messages per call; pass ?after=<next> to continue.
    return json(await replayUnparsed(dp, 5, url.searchParams.get("after")));
  }
  if (path === "/api/pair" && req.method === "POST") {
    const t = await createPairingToken(d.db, now, 15);
    if (!t.ok) return json({ error: "Too many links — wait 10 minutes." }, 429);
    return json({ url: `${url.origin}/#/pair?t=${t.token}`, minutes: 15 });
  }
  if (path === "/api/devices" && req.method === "GET") {
    const passkeys = await d.db.all("SELECT id, name, created_at, last_used_at FROM passkeys WHERE revoked_at IS NULL ORDER BY created_at");
    const push = await d.db.all("SELECT endpoint, user_agent, created_at, last_ok_at FROM push_subscriptions ORDER BY created_at");
    return json({ passkeys, push: push.map((p) => ({ ...p, endpoint: undefined, id: (p as { endpoint: string }).endpoint })), pushConfigured: !!vapidOf(d.env) });
  }
  if (path === "/api/passkeys/revoke" && req.method === "POST") {
    const b = await body<{ id?: string }>();
    const n = (await d.db.run("UPDATE passkeys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", now.toISOString(), String(b.id ?? ""))).changes;
    return json({ ok: n === 1 }, n === 1 ? 200 : 404);
  }

  if (path === "/api/summary" && req.method === "GET") {
    const s = await cycleSummary(d.db, dp.cfg, today);
    const sources = await sourceStatuses(d.db, dp.cfg, now);
    const investments = await investmentSummary(d.db, s.cycle.start, s.cycle.end);
    return json({ summary: s, sources, investments, settings: { thresholds: dp.cfg.thresholds, categoryWarnAt: dp.cfg.categoryWarnAt } });
  }

  if (path === "/api/meta" && req.method === "GET") {
    const accounts = await d.db.all("SELECT id, kind, institution, mask FROM accounts ORDER BY id");
    const used = (await d.db.all<{ category: string }>("SELECT DISTINCT category FROM transactions ORDER BY category")).map((r) => r.category);
    return json({ accounts, menu: CATEGORY_MENU.map((c, i) => ({ index: i, label: c.label, category: c.category })), categories: used,
      settings: { cycleLimitPaise: dp.cfg.cycleLimitPaise, bufferPaise: dp.cfg.bufferPaise } });
  }

  // ---- Transactions ----
  if (path === "/api/transactions" && req.method === "GET") {
    const where: string[] = ["1=1"], params: unknown[] = [];
    const q = url.searchParams;
    if (q.get("q")) { where.push("(upper(COALESCE(t.merchant,'')) LIKE ? OR upper(COALESCE(t.merchant_raw,'')) LIKE ? OR t.reference = ?)"); const like = `%${q.get("q")!.toUpperCase().replace(/[%_]/g, "")}%`; params.push(like, like, q.get("q")); }
    if (q.get("account")) { where.push("t.account_id = ?"); params.push(q.get("account")); }
    if (q.get("category")) { where.push("t.category = ?"); params.push(q.get("category")); }
    if (q.get("status")) { where.push("t.status = ?"); params.push(q.get("status")); } else { where.push("t.status != 'void'"); }
    if (q.get("kind")) { where.push("t.kind = ?"); params.push(q.get("kind")); }
    if (q.get("from")) { where.push("t.txn_date >= ?"); params.push(q.get("from")); }
    if (q.get("to")) { where.push("t.txn_date <= ?"); params.push(q.get("to")); }
    const min = parseIntParam(q.get("min")), max = parseIntParam(q.get("max"));
    if (min !== null) { where.push("t.amount_paise >= ?"); params.push(min); }
    if (max !== null) { where.push("t.amount_paise <= ?"); params.push(max); }
    if (q.get("review") === "1") where.push("EXISTS (SELECT 1 FROM review_items r WHERE r.transaction_id = t.id AND r.status = 'open')");
    const filterSql = where.join(" AND "), filterParams = [...params];
    const cursor = q.get("cursor");
    if (cursor) {
      const m = /^(\d{4}-\d{2}-\d{2})\|(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\|([\w-]+)$/.exec(cursor);
      if (!m) return json({ error: "bad_request" }, 400);
      const [, cd, cf, ci] = m;
      where.push("(t.txn_date, t.first_seen_at, t.id) < (?, ?, ?)"); params.push(cd, cf, ci);
    }
    const rows = await d.db.all<{ id: string; txn_date: string; first_seen_at: string }>(
      `SELECT t.id, t.txn_date, t.txn_time, t.amount_paise, t.direction, t.kind, t.merchant, t.category, t.bucket, t.status, t.account_id, t.first_seen_at,
              (SELECT GROUP_CONCAT(DISTINCT s.source) FROM transaction_sources s WHERE s.transaction_id = t.id) AS sources,
              EXISTS (SELECT 1 FROM review_items r WHERE r.transaction_id = t.id AND r.status = 'open') AS needs_review
         FROM transactions t WHERE ${where.join(" AND ")}
        ORDER BY t.txn_date DESC, t.first_seen_at DESC, t.id DESC LIMIT 51`, ...params);
    const page = rows.slice(0, 50);
    const lastRow = page.at(-1);
    // Totals for the whole filter (not just this page): answers "how much on Swiggy this month?".
    const tot = cursor ? null : await d.db.first<{ outflow: number | null; n: number }>(
      `SELECT SUM(CASE WHEN t.kind IN ('expense','debt_payment') AND t.direction='debit' THEN t.amount_paise
                       WHEN t.kind IN ('refund','reversal') AND t.direction='credit' THEN -t.amount_paise ELSE 0 END) AS outflow, COUNT(*) AS n
         FROM transactions t WHERE ${filterSql}`, ...filterParams);
    return json({ items: page, nextCursor: rows.length > 50 && lastRow ? `${lastRow.txn_date}|${lastRow.first_seen_at}|${lastRow.id}` : null,
      totals: tot ? { outflowPaise: tot.outflow ?? 0, count: tot.n } : null });
  }

  if (path === "/api/transactions" && req.method === "POST") {
    // Manual entry (cash, a missed purchase, income). A fallback — normal operation is automatic.
    const b = await body<{ date?: string; amountPaise?: number; direction?: string; merchant?: string; menuIndex?: number; note?: string }>();
    if (!b.date || !/^\d{4}-\d{2}-\d{2}$/.test(b.date) || !Number.isSafeInteger(b.amountPaise) || (b.amountPaise ?? 0) <= 0
        || (b.direction !== "debit" && b.direction !== "credit") || !b.merchant?.trim()) return json({ error: "bad_request" }, 400);
    const choice = b.menuIndex !== undefined ? CATEGORY_MENU[b.menuIndex] : undefined;
    const kind = choice?.kind ?? (b.direction === "debit" ? "expense" : "income");
    const bucket = choice?.bucket ?? (b.direction === "debit" ? "uncategorised" : "income");
    const category = choice?.category ?? (b.direction === "debit" ? "Uncategorised" : "Other income");
    const id = d.newId(), rawId = d.newId(), nowIso = now.toISOString();
    await d.db.batch([
      stmt("INSERT INTO accounts (id, kind, institution, label, created_at) VALUES ('cash','cash','Cash','Cash & manual',?) ON CONFLICT(id) DO NOTHING", nowIso),
      stmt(`INSERT INTO raw_events (id, source, source_event_id, body, received_at, ingested_at, live, status, parser) VALUES (?,?,?,?,?,?,0,'parsed','manual')`,
        rawId, "manual", rawId, JSON.stringify(b), nowIso, nowIso),
      stmt(`INSERT INTO transactions (id, account_id, direction, amount_paise, txn_date, kind, merchant_raw, merchant, bucket, category, category_source, status, confidence, first_seen_at, updated_at, notes)
            VALUES (?, 'cash', ?, ?, ?, ?, ?, ?, ?, ?, 'user', 'confirmed', 'high', ?, ?, ?)`,
        id, b.direction, b.amountPaise, b.date, kind, b.merchant.trim(), b.merchant.trim(), bucket, category, nowIso, nowIso, b.note?.slice(0, 500) ?? null),
      stmt(`INSERT INTO transaction_sources (raw_event_id, transaction_id, source, match_type, confidence, created_at) VALUES (?,?,?,?,?,?)`,
        rawId, id, "manual", "created", "high", nowIso),
      stmt(`INSERT INTO audit_log (id, entity, entity_id, action, detail, actor, at) VALUES (?,?,?,?,?,?,?)`, d.newId(), "transaction", id, "manual_entry", JSON.stringify(b), "user", nowIso),
    ]);
    return json({ ok: true, id }, 201);
  }

  if ((m = /^\/api\/transactions\/([\w-]+)$/.exec(path)) && req.method === "GET") {
    const t = await d.db.first("SELECT * FROM transactions WHERE id = ?", m[1]);
    if (!t) return json({ error: "not_found" }, 404);
    const sources = await d.db.all(
      `SELECT s.source, s.match_type, s.confidence, s.created_at, r.received_at, r.subject, substr(r.body, 1, 600) AS body
         FROM transaction_sources s JOIN raw_events r ON r.id = s.raw_event_id WHERE s.transaction_id = ? ORDER BY s.created_at`, m[1]);
    const audit = await d.db.all("SELECT action, detail, actor, at FROM audit_log WHERE entity = 'transaction' AND entity_id = ? ORDER BY at DESC LIMIT 10", m[1]);
    const reviews = await d.db.all("SELECT id, reason FROM review_items WHERE transaction_id = ? AND status = 'open'", m[1]);
    return json({ transaction: t, sources, audit, reviews });
  }

  if ((m = /^\/api\/transactions\/([\w-]+)\/(category|merchant|note|void|restore|unmerge)$/.exec(path)) && req.method === "POST") {
    const id = m[1]!, action = m[2]!;
    const nowIso = now.toISOString();
    const audit = (a: string, detail: unknown) => stmt(`INSERT INTO audit_log (id, entity, entity_id, action, detail, actor, at) VALUES (?,?,?,?,?,?,?)`,
      d.newId(), "transaction", id, a, JSON.stringify(detail), "user", nowIso);
    if (action === "category") {
      const b = await body<{ index?: number; always?: boolean }>();
      if (typeof b.index !== "number") return json({ error: "bad_request" }, 400);
      const r = await setCategory(dp, id, b.index, "user");
      if (!r.ok) return json({ error: "not_allowed" }, 409);
      const rule = b.always && r.canMakeRule ? await ruleFromTxn(dp, id, b.index) : null;
      return json({ ok: true, label: r.label, canMakeRule: r.canMakeRule, rule });
    }
    if (action === "merchant" || action === "note") {
      const b = await body<{ value?: string }>();
      const v = (b.value ?? "").trim().slice(0, action === "note" ? 500 : 80);
      if (action === "merchant" && !v) return json({ error: "bad_request" }, 400);
      const col = action === "merchant" ? "merchant" : "notes";
      const before = await d.db.first<Record<string, unknown>>(`SELECT ${col} AS v, status FROM transactions WHERE id = ?`, id);
      if (!before) return json({ error: "not_found" }, 404);
      await d.db.batch([stmt(`UPDATE transactions SET ${col} = ?, updated_at = ? WHERE id = ?`, v || null, nowIso, id), audit(`${action}_set`, { from: before.v, to: v })]);
      return json({ ok: true });
    }
    if (action === "void") {
      // Removing a record changes totals: the client must confirm explicitly.
      const b = await body<{ confirm?: boolean }>();
      if (b.confirm !== true) return json({ error: "confirmation_required" }, 400);
      const t = await d.db.first<{ status: string; reference: string | null }>("SELECT status, reference FROM transactions WHERE id = ?", id);
      if (!t || t.status === "void") return json({ error: "not_allowed" }, 409);
      await d.db.batch([
        stmt("UPDATE transactions SET status = 'void', reference = NULL, notes = ?, updated_at = ? WHERE id = ?", JSON.stringify({ voided: "user", reference: t.reference, previous: t.status }), nowIso, id),
        stmt("UPDATE review_items SET status = 'resolved', resolved_at = ? WHERE transaction_id = ? AND status = 'open'", nowIso, id),
        audit("voided", { by: "dashboard" }),
      ]);
      return json({ ok: true });
    }
    if (action === "restore") {
      const t = await d.db.first<{ status: string; notes: string | null; account_id: string }>("SELECT status, notes, account_id FROM transactions WHERE id = ?", id);
      const n = t?.notes ? JSON.parse(t.notes) as { voided?: string; reference?: string | null; previous?: string; merged_into?: string } : null;
      if (!t || t.status !== "void" || !n?.voided) return json({ error: n?.merged_into ? "use_unmerge" : "not_allowed" }, 409);
      const clash = n.reference ? await d.db.first("SELECT 1 AS x FROM transactions WHERE account_id = ? AND reference = ?", t.account_id, n.reference) : null;
      await d.db.batch([
        stmt("UPDATE transactions SET status = ?, reference = ?, notes = NULL, updated_at = ? WHERE id = ?", n.previous && n.previous !== "void" ? n.previous : "provisional", clash ? null : n.reference ?? null, nowIso, id),
        audit("restored", {}),
      ]);
      return json({ ok: true });
    }
    return json({ ok: await unmerge(dp, id) });
  }

  // ---- Review queue ----
  if (path === "/api/review" && req.method === "GET") {
    const items = await d.db.all(
      `SELECT r.id, r.reason, r.created_at, t.id AS txn_id, t.amount_paise, t.direction, t.merchant, t.txn_date, t.account_id, t.category,
              c.id AS cand_id, c.txn_date AS cand_date, c.merchant AS cand_merchant, c.amount_paise AS cand_amount
         FROM review_items r JOIN transactions t ON t.id = r.transaction_id LEFT JOIN transactions c ON c.id = r.candidate_txn_id
        WHERE r.status = 'open' AND t.status != 'void' ORDER BY t.txn_date DESC LIMIT 100`);
    return json({ items });
  }
  if ((m = /^\/api\/review\/([\w-]+)\/(merge|keep|void|transfer)$/.exec(path)) && req.method === "POST") {
    const fn = { merge: mergeReview, keep: keepReview, void: voidReview, transfer: confirmSelfTransfer }[m[2] as "merge"];
    return json({ ok: await fn(dp, m[1]!) });
  }

  // ---- Budgets, caps, bills ----
  if (path === "/api/settings" && req.method === "POST") {
    const b = await body<{ cycleLimitPaise?: number; bufferPaise?: number }>();
    const ok = (v: unknown, min: number) => typeof v === "number" && Number.isSafeInteger(v) && v >= min;
    if (b.cycleLimitPaise !== undefined) { if (!ok(b.cycleLimitPaise, 1)) return json({ error: "bad_request" }, 400); await saveSetting(d.db, "cycleLimitPaise", b.cycleLimitPaise); }
    if (b.bufferPaise !== undefined) { if (!ok(b.bufferPaise, 0)) return json({ error: "bad_request" }, 400); await saveSetting(d.db, "bufferPaise", b.bufferPaise); }
    return json({ ok: true });
  }
  if (path === "/api/caps" && req.method === "POST") {
    const b = await body<{ category?: string; limitPaise?: number }>();
    if (!b.category?.trim() || !Number.isSafeInteger(b.limitPaise) || (b.limitPaise ?? 0) <= 0) return json({ error: "bad_request" }, 400);
    return json({ ok: true, ...(await setCap(d.db, b.category, b.limitPaise!, now.toISOString())) });
  }
  if (path === "/api/caps/delete" && req.method === "POST") {
    const b = await body<{ category?: string }>();
    return json({ ok: await removeCap(d.db, b.category ?? "") });
  }
  if (path === "/api/bills" && req.method === "GET") {
    const all = await d.db.all("SELECT id, name, pattern, amount_paise, due_day, kind, counts_in_limit, status, created_from FROM obligations WHERE status != 'dismissed' ORDER BY status, due_day, name");
    return json({ items: all });
  }
  if (path === "/api/bills" && req.method === "POST") {
    const b = await body<{ name?: string; amountPaise?: number; dueDay?: number | null }>();
    const name = b.name?.trim() ?? "";
    if (name.length < 2 || !Number.isSafeInteger(b.amountPaise) || (b.amountPaise ?? 0) <= 0
        || (b.dueDay !== undefined && b.dueDay !== null && !(Number.isInteger(b.dueDay) && b.dueDay >= 1 && b.dueDay <= 31))) return json({ error: "bad_request" }, 400);
    const kind = inferBillKind(name), id = d.newId();
    await addObligation(d.db, { id, name, pattern: name, amount_paise: b.amountPaise!, due_day: b.dueDay ?? null, kind, counts_in_limit: kind === "sip" ? 0 : 1, created_from: "user" }, now.toISOString());
    return json({ ok: true, id, kind }, 201);
  }
  if ((m = /^\/api\/bills\/([\w-]+)\/(activate|dismiss)$/.exec(path)) && req.method === "POST") {
    return json({ ok: await setObligationStatus(d.db, m[1]!, m[2] === "activate" ? "active" : "dismissed") });
  }

  // ---- Imports ----
  if (path === "/api/import" && req.method === "POST") {
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (bytes.length > 2 * 1024 * 1024) return json({ error: "file_too_large" }, 413);
    return json(await createImport(dp, { bytes, fileName: url.searchParams.get("filename"), channel: "api", accountId: url.searchParams.get("account") || undefined }));
  }
  if ((m = /^\/api\/import\/([\w-]+)\/(commit|cancel|account)$/.exec(path)) && req.method === "POST") {
    if (m[2] === "commit") {
      const budget = Number(d.env.D1_QUERY_BUDGET ?? "45");
      return json(await commitJob(dp, m[1]!, Number.isFinite(budget) && budget >= 20 ? budget : 45));
    }
    if (m[2] === "cancel") return json({ ok: await cancelJob(dp, m[1]!) });
    return json(await setImportAccount(dp, m[1]!, url.searchParams.get("account") ?? ""));
  }
  if (path === "/api/imports" && req.method === "GET") {
    return json({ items: await d.db.all("SELECT id, file_name, account_id, status, summary, created_at, committed_at FROM import_jobs ORDER BY created_at DESC LIMIT 20") });
  }

  // ---- Statement PDFs waiting to be imported (read in the browser; the password never reaches the server) ----
  if (path === "/api/documents" && req.method === "GET") {
    return json({ items: await d.db.all("SELECT id, source, file_name, subject, sender, size_bytes, received_at FROM pending_documents WHERE status = 'pending' ORDER BY received_at DESC LIMIT 20") });
  }
  if ((m = /^\/api\/documents\/([\w-]+)\/file$/.exec(path)) && req.method === "GET") {
    const doc = await d.db.first<{ content_b64: string | null; file_name: string | null }>("SELECT content_b64, file_name FROM pending_documents WHERE id = ? AND status = 'pending'", m[1]);
    if (!doc?.content_b64) return json({ error: "not_found" }, 404);
    return new Response(fromBase64(doc.content_b64), { headers: { "content-type": "application/pdf", "cache-control": "no-store", ...SECURITY_HEADERS } });
  }
  if ((m = /^\/api\/documents\/([\w-]+)\/(imported|dismiss)$/.exec(path)) && req.method === "POST") {
    // Once read, the file itself is deleted; only the record that it arrived remains.
    const r = await d.db.run("UPDATE pending_documents SET status = ?, content_b64 = NULL, closed_at = ? WHERE id = ? AND status = 'pending'",
      m[2] === "imported" ? "imported" : "dismissed", now.toISOString(), m[1]);
    return json({ ok: r.changes > 0 });
  }

  // ---- Savings goals ----
  if (path === "/api/goals" && req.method === "GET") return json({ items: await goalProgress(d.db, today) });
  if (path === "/api/goals" && req.method === "POST") {
    const b = await body<{ name?: string; targetPaise?: number; targetDate?: string; savedPaise?: number; pattern?: string }>();
    const target = b.targetDate ? parseTargetDate(b.targetDate, today) : null;
    if (!b.name?.trim() || !Number.isSafeInteger(b.targetPaise) || (b.targetPaise ?? 0) <= 0 || (b.targetDate && !target)
        || (b.savedPaise !== undefined && !(Number.isSafeInteger(b.savedPaise) && b.savedPaise >= 0))) return json({ error: "bad_request" }, 400);
    const id = d.newId();
    await addGoal(d.db, { id, name: b.name.trim().slice(0, 60), targetPaise: b.targetPaise!, targetDate: target, savedPaise: b.savedPaise, pattern: b.pattern?.slice(0, 60) }, now.toISOString());
    return json({ ok: true, id }, 201);
  }
  if ((m = /^\/api\/goals\/([\w-]+)$/.exec(path)) && req.method === "POST") {
    const b = await body<{ savedPaise?: number; pattern?: string | null; archive?: boolean; done?: boolean }>();
    if (b.savedPaise !== undefined && !(Number.isSafeInteger(b.savedPaise) && b.savedPaise >= 0)) return json({ error: "bad_request" }, 400);
    const r = await d.db.run(`UPDATE goals SET saved_paise = COALESCE(?, saved_paise), pattern = CASE WHEN ? THEN ? ELSE pattern END,
        status = CASE WHEN ? THEN 'archived' WHEN ? THEN 'done' ELSE status END, updated_at = ? WHERE id = ?`,
      b.savedPaise ?? null, b.pattern !== undefined ? 1 : 0, b.pattern?.trim().toUpperCase() || null, b.archive ? 1 : 0, b.done ? 1 : 0, now.toISOString(), m[1]);
    return json({ ok: r.changes > 0 });
  }

  // ---- Health & data ----
  if (path === "/api/status" && req.method === "GET") {
    const [unparsed, failed, sessions] = await Promise.all([
      d.db.all("SELECT id, source, sender, subject, received_at, detail FROM raw_events WHERE status = 'unparsed' ORDER BY received_at DESC LIMIT 20"),
      d.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM notification_events WHERE status = 'failed'"),
      d.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE revoked_at IS NULL AND expires_at > ?", now.toISOString()),
    ]);
    return json({ sources: await sourceStatuses(d.db, dp.cfg, now), unparsed, failedNotifications: failed?.n ?? 0, activeSessions: sessions?.n ?? 0 });
  }
  if (path === "/api/export" && req.method === "GET") {
    const [transactions, sources, rules, accounts, settings, reviews, obligations, caps] = await Promise.all([
      d.db.all("SELECT * FROM transactions ORDER BY txn_date, first_seen_at"), d.db.all("SELECT * FROM transaction_sources"),
      d.db.all("SELECT * FROM category_rules"), d.db.all("SELECT * FROM accounts"), d.db.all("SELECT * FROM settings"),
      d.db.all("SELECT * FROM review_items"), d.db.all("SELECT * FROM obligations"), d.db.all("SELECT * FROM category_budgets"),
    ]);
    const goals = await d.db.all("SELECT * FROM goals");
    return json({ exported_at: now.toISOString(), accounts, transactions, transaction_sources: sources, category_rules: rules, review_items: reviews,
      obligations, category_budgets: caps, goals, settings }, 200, { "content-disposition": `attachment; filename="paisa-watch-${today}.json"` });
  }

  return json({ error: "not_found" }, 404);
}
