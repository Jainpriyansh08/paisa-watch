import { bearerOk, safeEqual, sha256Hex, verifySigned } from "./auth";
import { cycleSummary, type CycleSummary } from "./budget";
import { loadConfig, type Config } from "./config";
import type { Db } from "./db";
import { sourceStatuses, touchSource } from "./health";
import { ingest, type Outcome } from "./ingest";
import { formatPaise } from "./money";
import { buildTxnAlert, notifyOnce, retryFailed, type NotifyDeps } from "./notify";
import { sendTelegram, type FetchFn } from "./telegram";
import { istDate } from "./time";
import type { Direction, Kind, RawInput } from "./types";

export interface Env {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  SMS_INGEST_TOKEN?: string;
  GMAIL_HMAC_SECRET?: string;
  API_TOKEN?: string;
  RAW_RETENTION_DAYS?: string;
}

export interface AppDeps { db: Db; env: Env; fetchFn: FetchFn; now: () => Date; newId: () => string }

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function notifyDeps(d: AppDeps): NotifyDeps {
  return { db: d.db, fetchFn: d.fetchFn, token: d.env.TELEGRAM_BOT_TOKEN, chatId: d.env.TELEGRAM_CHAT_ID, now: d.now, newId: d.newId };
}

/** After a new canonical transaction is created from a live source, send exactly one alert. */
async function alertFor(d: AppDeps, cfg: Config, o: Outcome): Promise<void> {
  if ((o.status !== "created" && o.status !== "needs_review") || !o.live) return;
  const t = await d.db.first<{ id: string; kind: Kind; direction: Direction; amount_paise: number; merchant: string | null; category: string; status: string; txn_date: string }>(
    "SELECT id, kind, direction, amount_paise, merchant, category, status, txn_date FROM transactions WHERE id = ?", o.transactionId);
  if (!t) return;
  const today = istDate(d.now());
  const summary = await cycleSummary(d.db, cfg, today);
  if (t.txn_date < summary.cycle.start) return; // belongs to a closed cycle: report in reviews, not as a live ping
  const alert = buildTxnAlert({ id: t.id, kind: t.kind, direction: t.direction, amountPaise: t.amount_paise, merchant: t.merchant,
    category: t.category, needsReview: t.status === "needs_review" }, summary, cfg);
  if (alert) await notifyOnce(notifyDeps(d), `txn:${t.id}`, "txn_alert", alert, t.id);
}

async function processRaw(d: AppDeps, cfg: Config, raw: RawInput): Promise<Outcome> {
  const o = await ingest(raw, { db: d.db, cfg, now: d.now, newId: d.newId });
  await alertFor(d, cfg, o);
  return o;
}

interface GmailMsg { id: string; from: string; subject: string; body: string; receivedAt: string }

export async function handle(req: Request, d: AppDeps): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const nowIso = d.now().toISOString();

  if (req.method === "GET" && path === "/v1/health") return json({ ok: true });

  // ---- Gmail poller (Apps Script) — HMAC signed ----
  if (req.method === "POST" && path === "/v1/ingest/gmail") {
    const body = await req.text();
    if (!(await verifySigned(d.env.GMAIL_HMAC_SECRET, req.headers.get("x-pw-timestamp"), req.headers.get("x-pw-signature"), body, d.now().getTime()))) {
      return json({ error: "unauthorized" }, 401);
    }
    const payload = JSON.parse(body) as { messages: GmailMsg[]; live?: boolean };
    if (!Array.isArray(payload.messages) || payload.messages.length > 100) return json({ error: "bad_request" }, 400);
    const cfg = await loadConfig(d.db);
    const counts: Record<string, number> = {};
    let failed = 0;
    for (const m of payload.messages) {
      try {
        const o = await processRaw(d, cfg, { source: "gmail", sourceEventId: m.id, sender: m.from, subject: m.subject,
          body: m.body, receivedAt: m.receivedAt, live: payload.live !== false });
        counts[o.status] = (counts[o.status] ?? 0) + 1;
      } catch (e) {
        failed++; console.error("gmail ingest failed", m.id, (e as Error).message);
      }
    }
    await touchSource(d.db, "gmail", nowIso, payload.messages.length - (counts.duplicate_event ?? 0));
    return json({ ok: failed === 0, counts, failed }, failed ? 207 : 200);
  }

  // ---- iPhone Shortcut SMS forwarder — bearer token ----
  if (req.method === "POST" && path === "/v1/ingest/sms") {
    if (!bearerOk(req, d.env.SMS_INGEST_TOKEN)) return json({ error: "unauthorized" }, 401);
    const recent = await d.db.first<{ n: number }>(
      "SELECT COUNT(*) AS n FROM raw_events WHERE source='sms' AND ingested_at >= ?", new Date(d.now().getTime() - 60_000).toISOString());
    if ((recent?.n ?? 0) >= 30) return json({ error: "rate_limited" }, 429);
    const p = (await req.json().catch(() => null)) as { text?: unknown; sender?: unknown; received_at?: unknown } | null;
    const text = typeof p?.text === "string" ? p.text.trim() : "";
    if (!text || text.length > 2000) return json({ error: "bad_request" }, 400);
    const sender = typeof p?.sender === "string" ? p.sender.slice(0, 100) : null;
    const ra = typeof p?.received_at === "string" && !Number.isNaN(Date.parse(p.received_at)) ? new Date(p.received_at).toISOString() : nowIso;
    const cfg = await loadConfig(d.db);
    // Same SMS forwarded twice → same id → ignored. Two different payments always differ in text (ref/balance).
    const sourceEventId = await sha256Hex(`${sender ?? ""}|${text.replace(/\s+/g, " ")}`);
    const o = await processRaw(d, cfg, { source: "sms", sourceEventId, sender, body: text, receivedAt: ra, live: true });
    await touchSource(d.db, "sms", nowIso, o.status === "created" || o.status === "linked" || o.status === "needs_review" ? 1 : 0);
    return json({ ok: true, status: o.status });
  }

  // ---- Telegram bot webhook ----
  if (req.method === "POST" && path === "/v1/telegram") {
    const secret = d.env.TELEGRAM_WEBHOOK_SECRET;
    if (!secret || !safeEqual(req.headers.get("x-telegram-bot-api-secret-token") ?? "", secret)) return json({ error: "unauthorized" }, 401);
    const update = (await req.json().catch(() => null)) as { message?: { chat?: { id?: number }; text?: string } } | null;
    const chatId = String(update?.message?.chat?.id ?? "");
    const text = update?.message?.text?.trim() ?? "";
    if (!chatId || !text.startsWith("/")) return json({ ok: true });
    if (!d.env.TELEGRAM_CHAT_ID) {
      // Setup mode: tell the owner their chat id so it can be configured. Nothing else is answered.
      if (text.startsWith("/whoami") && d.env.TELEGRAM_BOT_TOKEN) await sendTelegram(d.fetchFn, d.env.TELEGRAM_BOT_TOKEN, chatId, `Your chat id: ${chatId}`, false);
      return json({ ok: true });
    }
    if (chatId !== d.env.TELEGRAM_CHAT_ID) return json({ ok: true }); // ignore strangers silently
    const reply = await command(d, text.split(/\s+/)[0]!.split("@")[0]!.toLowerCase());
    if (d.env.TELEGRAM_BOT_TOKEN) await sendTelegram(d.fetchFn, d.env.TELEGRAM_BOT_TOKEN, chatId, reply, false);
    return json({ ok: true });
  }

  // ---- Private read API (future dashboard) ----
  if (req.method === "GET" && (path === "/v1/summary" || path === "/v1/export")) {
    if (!bearerOk(req, d.env.API_TOKEN)) return json({ error: "unauthorized" }, 401);
    const cfg = await loadConfig(d.db);
    if (path === "/v1/summary") {
      return json({ summary: await cycleSummary(d.db, cfg, istDate(d.now())), sources: await sourceStatuses(d.db, cfg, d.now()) });
    }
    const [transactions, sources, rules, accounts, settings] = await Promise.all([
      d.db.all("SELECT * FROM transactions ORDER BY txn_date, first_seen_at"),
      d.db.all("SELECT * FROM transaction_sources"),
      d.db.all("SELECT * FROM category_rules"),
      d.db.all("SELECT * FROM accounts"),
      d.db.all("SELECT * FROM settings"),
    ]);
    return json({ exported_at: nowIso, accounts, transactions, transaction_sources: sources, category_rules: rules, settings });
  }

  return json({ error: "not_found" }, 404);
}

function fmtSummary(s: CycleSummary): string {
  const lines = [
    `Salary cycle ${s.cycle.label}`,
    `Spent: ${formatPaise(s.outflowPaise)} / ${formatPaise(s.limitPaise)}`,
    s.remainingPaise >= 0
      ? `Left: ${formatPaise(s.remainingPaise)} · ~${formatPaise(s.dailyAllowancePaise)}/day for ${s.daysLeft} day(s)`
      : `Over plan by ${formatPaise(-s.remainingPaise)}`,
  ];
  if (s.projectedPaise !== null) lines.push(`Pace estimate for the cycle: ${formatPaise(s.projectedPaise)}`);
  if (s.incomePaise) lines.push(`Income: ${formatPaise(s.incomePaise)}`);
  if (s.investedPaise) lines.push(`Invested: ${formatPaise(s.investedPaise)}`);
  const top = s.byCategory.filter((c) => c.paise > 0).slice(0, 6);
  if (top.length) lines.push("", "Top categories:", ...top.map((c) => `• ${c.category}: ${formatPaise(c.paise)} (${c.count})`));
  if (s.openReview) lines.push("", `${s.openReview} item(s) need review — /review`);
  return lines.join("\n");
}

async function todayText(d: AppDeps, cfg: Config): Promise<string> {
  const today = istDate(d.now());
  const rows = await d.db.all<{ amount_paise: number; merchant: string | null; category: string; kind: Kind; direction: Direction }>(
    "SELECT amount_paise, merchant, category, kind, direction FROM transactions WHERE txn_date = ? AND status != 'void' ORDER BY first_seen_at", today);
  const spend = rows.filter((r) => (r.kind === "expense" || r.kind === "debt_payment") && r.direction === "debit");
  const total = spend.reduce((a, r) => a + r.amount_paise, 0);
  const s = await cycleSummary(d.db, cfg, today);
  const items = spend.slice(-10).map((r) => `• ${formatPaise(r.amount_paise)} ${r.merchant ?? "?"} (${r.category})`);
  return [`Today: ${formatPaise(total)} across ${spend.length} payment(s)`, ...items, "", fmtSummary(s)].join("\n");
}

async function statusText(d: AppDeps, cfg: Config): Promise<string> {
  const st = await sourceStatuses(d.db, cfg, d.now());
  const icon = { ok: "✅", stale: "⚠️", never: "⚪", error: "❌" } as const;
  const ago = (iso: string | null) => (iso ? `${Math.round((d.now().getTime() - Date.parse(iso)) / 60000)} min ago` : "never");
  const lines = st.map((s) => `${icon[s.state]} ${s.source}: last contact ${ago(s.lastSeenAt)}, last event ${ago(s.lastEventAt)}${s.lastError ? `\n   error: ${s.lastError.slice(0, 120)}` : ""}`);
  const unparsed = await d.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM raw_events WHERE status='unparsed'");
  if (unparsed?.n) lines.push(`❓ ${unparsed.n} message(s) could not be parsed — parsers need updating.`);
  lines.push("", "SMS has no heartbeat: silence can mean no payments or a broken Shortcut.");
  return lines.join("\n");
}

async function reviewText(d: AppDeps): Promise<string> {
  const rows = await d.db.all<{ reason: string; amount_paise: number; merchant: string | null; txn_date: string }>(
    `SELECT r.reason, t.amount_paise, t.merchant, t.txn_date FROM review_items r JOIN transactions t ON t.id = r.transaction_id
      WHERE r.status='open' ORDER BY t.txn_date DESC LIMIT 10`);
  if (!rows.length) return "Nothing to review. 🎉";
  return ["Needs review (latest 10):", ...rows.map((r) => `• ${r.txn_date} ${formatPaise(r.amount_paise)} ${r.merchant ?? "?"} — ${r.reason.replace(/_/g, " ")}`),
    "", "Corrections from the dashboard arrive in Phase 2/4."].join("\n");
}

async function command(d: AppDeps, cmd: string): Promise<string> {
  const cfg = await loadConfig(d.db);
  switch (cmd) {
    case "/today": return todayText(d, cfg);
    case "/month": case "/left": return fmtSummary(await cycleSummary(d.db, cfg, istDate(d.now())));
    case "/status": return statusText(d, cfg);
    case "/review": return reviewText(d);
    default: return "Commands: /today /month /left /review /status";
  }
}

/** Every 10 minutes: retry failed alerts, flag a silent Gmail poller, prune old raw bodies. */
export async function cron(d: AppDeps, cronExpr: string): Promise<void> {
  const cfg = await loadConfig(d.db);
  const nd = notifyDeps(d);
  const now = d.now();
  if (cronExpr === "30 16 * * *") {
    // 22:00 IST daily digest
    const today = istDate(now);
    await notifyOnce(nd, `digest:${today}`, "digest", { level: "quiet", text: `🌙 Daily summary\n${await todayText(d, cfg)}` });
    return;
  }
  await retryFailed(nd);
  for (const s of await sourceStatuses(d.db, cfg, now)) {
    if (s.source === "gmail" && s.state === "stale") {
      await notifyOnce(nd, `stale:gmail:${istDate(now)}`, "stale_source", {
        level: "loud", text: `⚠️ Gmail sync hasn't checked in since ${s.lastSeenAt ?? "ever"}. Card spending may be missing from totals. Check the Apps Script triggers.` });
    }
  }
  const days = Number(d.env.RAW_RETENTION_DAYS ?? "400");
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  await d.db.run("UPDATE raw_events SET body = NULL WHERE body IS NOT NULL AND received_at < ?", cutoff);
}
