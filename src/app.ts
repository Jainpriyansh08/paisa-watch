import { bearerOk, safeEqual, sha256Hex, verifySigned } from "./auth";
import { handleWeb, SECURITY_HEADERS } from "./web";
import { fromBase64, storeDocument } from "./documents";
import { WEB_ASSETS } from "./web-assets";
import { handleTelegram, importDoneText, queryBudget, todayText, type TgUpdate } from "./bot";
import { cycleSummary } from "./budget";
import { loadConfig, type Config } from "./config";
import type { Db } from "./db";
import { sourceStatuses, touchSource } from "./health";
import { cancelJob, commitJob, committingJobs, createImport, ImportFailedError, setImportAccount } from "./importer";
import { ingest, type Deps, type Outcome } from "./ingest";
import { buildTxnAlert, notifyOnce, retryFailed, type NotifyDeps } from "./notify";
import { recoverOrphans, replayUnparsed, unmerge } from "./review";
import type { FetchFn } from "./telegram";
import { addDays, diffDays, istDate } from "./time";
import { resolveCycle } from "./cycle";
import { formatPaise, ordinal } from "./money";
import { addObligation, detectRecurring } from "./obligations";
import { cycleReviewText, weeklyReviewText } from "./reviews";
import type { Direction, Kind, RawInput } from "./types";

export interface Env {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  SMS_INGEST_TOKEN?: string;
  GMAIL_HMAC_SECRET?: string;
  API_TOKEN?: string;
  RAW_RETENTION_DAYS?: string;
  /** D1 queries one request may use: 45 fits the Free plan's 50; on Workers Paid (1,000) set ~900. */
  D1_QUERY_BUDGET?: string;
  /** Local end-to-end tests only: send Telegram API calls to a fake server instead of api.telegram.org. */
  TELEGRAM_API_BASE?: string;
}

/** Each Gmail alert costs up to ~20 D1 queries; keep a request within the Free plan's 50. */
export const MAX_GMAIL_PER_REQUEST = 2;

export interface AppDeps {
  db: Db; env: Env; fetchFn: FetchFn; now: () => Date; newId: () => string;
  /** Public origin of this Worker (for sign-in links); taken from the incoming request. */
  origin?: string;
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function notifyDeps(d: AppDeps): NotifyDeps {
  return { db: d.db, fetchFn: d.fetchFn, token: d.env.TELEGRAM_BOT_TOKEN, chatId: d.env.TELEGRAM_CHAT_ID, now: d.now, newId: d.newId };
}
const ingestDeps = (d: AppDeps, cfg: Config): Deps => ({ db: d.db, cfg, now: d.now, newId: d.newId });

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
  const o = await ingest(raw, ingestDeps(d, cfg));
  await alertFor(d, cfg, o);
  return o;
}

interface GmailMsg { id: string; from: string; subject: string; body: string; receivedAt: string }

export async function handle(req: Request, d: AppDeps): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const nowIso = d.now().toISOString();

  if (req.method === "GET" && path === "/v1/health") return json({ ok: true });

  // ---- Dashboard: static app shell + session-authenticated API ----
  if (req.method === "GET" || req.method === "HEAD") {
    const asset = WEB_ASSETS[path === "/" ? "/index.html" : path];
    if (asset) {
      const headers: Record<string, string> = { "content-type": asset.type, etag: `"${asset.etag}"`, "cache-control": "no-cache", ...SECURITY_HEADERS };
      if (req.headers.get("if-none-match") === `"${asset.etag}"`) return new Response(null, { status: 304, headers });
      const body = asset.base64 ? Uint8Array.from(atob(asset.body), (c) => c.charCodeAt(0)) : asset.body;
      return new Response(req.method === "HEAD" ? null : body, { headers });
    }
  }
  const web = await handleWeb(req, { ...d, origin: url.origin });
  if (web) return web;

  // ---- Gmail poller (Apps Script) — HMAC signed ----
  if (req.method === "POST" && path === "/v1/ingest/gmail") {
    const body = await req.text();
    if (!(await verifySigned(d.env.GMAIL_HMAC_SECRET, req.headers.get("x-pw-timestamp"), req.headers.get("x-pw-signature"), body, d.now().getTime()))) {
      return json({ error: "unauthorized" }, 401);
    }
    const payload = JSON.parse(body) as { messages: GmailMsg[]; live?: boolean };
    if (!Array.isArray(payload.messages)) return json({ error: "bad_request" }, 400);
    if (payload.messages.length > MAX_GMAIL_PER_REQUEST) return json({ error: "too_many_messages", max: MAX_GMAIL_PER_REQUEST }, 413);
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

  // ---- Statement PDFs from the Gmail poller — HMAC signed, imported later from the dashboard ----
  if (req.method === "POST" && path === "/v1/ingest/document") {
    const body = await req.text();
    if (body.length > 2_000_000) return json({ error: "too_large" }, 413);
    if (!(await verifySigned(d.env.GMAIL_HMAC_SECRET, req.headers.get("x-pw-timestamp"), req.headers.get("x-pw-signature"), body, d.now().getTime()))) {
      return json({ error: "unauthorized" }, 401);
    }
    const p = JSON.parse(body) as { fileName?: string; subject?: string; from?: string; receivedAt?: string; contentB64?: string };
    if (!p.contentB64) return json({ error: "bad_request" }, 400);
    const r = await storeDocument(d.db, d.newId, { source: "gmail", fileName: p.fileName ?? null, subject: p.subject, sender: p.from,
      bytes: fromBase64(p.contentB64), receivedAt: p.receivedAt ?? nowIso });
    if (r.status === "stored") {
      await notifyOnce(notifyDeps(d), `document:${r.id}`, "document", { level: "quiet",
        text: `📄 Statement received by email: ${p.fileName ?? "PDF"}.\nImport it from the dashboard → More → Import (the PDF password is typed there and never leaves your phone). /dashboard` });
    }
    return json({ ok: r.status !== "rejected", status: r.status, ...(r.status === "rejected" ? { reason: r.reason } : {}) }, r.status === "rejected" ? 422 : 200);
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
    const update = (await req.json().catch(() => null)) as TgUpdate | null;
    if (update) await handleTelegram({ ...d, origin: url.origin }, update);
    return json({ ok: true }); // always 200 so Telegram doesn't redeliver
  }

  // ---- Private API (Bearer API_TOKEN) ----
  if (path.startsWith("/v1/") && ["/v1/summary", "/v1/export", "/v1/import", "/v1/replay"].some((p) => path.startsWith(p)) || path.startsWith("/v1/transactions/")) {
    if (!bearerOk(req, d.env.API_TOKEN)) return json({ error: "unauthorized" }, 401);
    const cfg = await loadConfig(d.db);
    const deps = ingestDeps(d, cfg);

    if (req.method === "GET" && path === "/v1/summary") {
      return json({ summary: await cycleSummary(d.db, cfg, istDate(d.now())), sources: await sourceStatuses(d.db, cfg, d.now()) });
    }
    if (req.method === "GET" && path === "/v1/export") {
      const [transactions, sources, rules, accounts, settings, reviews, imports] = await Promise.all([
        d.db.all("SELECT * FROM transactions ORDER BY txn_date, first_seen_at"),
        d.db.all("SELECT * FROM transaction_sources"),
        d.db.all("SELECT * FROM category_rules"),
        d.db.all("SELECT * FROM accounts"),
        d.db.all("SELECT * FROM settings"),
        d.db.all("SELECT * FROM review_items"),
        d.db.all("SELECT id, file_name, account_id, status, summary, created_at, committed_at FROM import_jobs"),
      ]);
      return json({ exported_at: nowIso, accounts, transactions, transaction_sources: sources, category_rules: rules, review_items: reviews, import_jobs: imports, settings });
    }
    // Statement import: POST raw file bytes → preview; then commit or cancel.
    if (req.method === "POST" && path === "/v1/import") {
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (bytes.length > 2 * 1024 * 1024) return json({ error: "file_too_large" }, 413);
      return json(await createImport(deps, { bytes, fileName: url.searchParams.get("filename"), channel: "api", accountId: url.searchParams.get("account") ?? undefined }));
    }
    const job = /^\/v1\/import\/([\w-]+)\/(commit|cancel|account)$/.exec(path);
    if (req.method === "POST" && job) {
      if (job[2] === "commit") return json(await commitJob(deps, job[1]!, queryBudget(d))); // call again while done=false
      if (job[2] === "cancel") return json({ ok: await cancelJob(deps, job[1]!) });
      return json(await setImportAccount(deps, job[1]!, url.searchParams.get("account") ?? ""));
    }
    if (req.method === "POST" && path === "/v1/replay") return json(await replayUnparsed(deps));
    const um = /^\/v1\/transactions\/([\w-]+)\/unmerge$/.exec(path);
    if (req.method === "POST" && um) return json({ ok: await unmerge(deps, um[1]!) });
  }

  return json({ error: "not_found" }, 404);
}

/**
 * Schedules (each is its own invocation with its own D1 query budget):
 * "* * * * *"     due reminders; continue a statement import committing in chunks.
 * "*\/10 * * * *" maintenance, rotated by slot so each run stays small:
 *                  :00/:30 retries + orphan recovery · :10/:40 source staleness + housekeeping · :20/:50 cycle review + bill detection.
 * "30 16 * * *"   22:00 IST daily digest.
 * "30 15 * * SUN"   Sunday 21:00 IST weekly review.
 */
export async function cron(d: AppDeps, cronExpr: string): Promise<void> {
  const cfg = await loadConfig(d.db);
  const nd = notifyDeps(d);
  const now = d.now();
  const today = istDate(now);
  if (cronExpr === "* * * * *") {
    const due = await d.db.all<{ id: string; text: string }>(
      "SELECT id, text FROM reminders WHERE status = 'pending' AND due_at <= ? ORDER BY due_at LIMIT 3", now.toISOString());
    for (const r of due) {
      await notifyOnce(nd, `reminder:${r.id}`, "reminder", { level: "loud", text: r.text });
      await d.db.run("UPDATE reminders SET status = 'sent' WHERE id = ?", r.id);
    }
    const [job] = await committingJobs(ingestDeps(d, cfg));
    if (!job) return;
    let r: Awaited<ReturnType<typeof commitJob>>;
    try {
      r = await commitJob(ingestDeps(d, cfg), job.id, queryBudget(d) - 4 - due.length * 5);
    } catch (e) {
      // The job keeps its progress and is retried next minute; after too many failures it is stopped ('failed').
      console.error("import chunk failed", job.id, (e as Error)?.stack ?? e);
      if (e instanceof ImportFailedError) {
        await notifyOnce(nd, `import-failed:${job.id}`, "import_failed", { level: "loud", text:
          "⚠️ A statement import failed repeatedly and was stopped. Nothing more from that file will be applied; rows already imported stay. Send the file again to retry." });
      }
      return;
    }
    if (r.ok && r.done) await notifyOnce(nd, `import:${job.id}`, "import_done", { level: "quiet", text: importDoneText(r.summary) });
    return;
  }
  if (cronExpr === "30 16 * * *") {
    await notifyOnce(nd, `digest:${today}`, "digest", { level: "quiet", text: `🌙 Daily summary\n${await todayText(d, cfg)}` });
    return;
  }
  if (cronExpr === "30 15 * * SUN") {
    await notifyOnce(nd, `weekly:${today}`, "weekly_review", { level: "quiet", text: await weeklyReviewText(d.db, cfg, today) });
    return;
  }

  const slot = Math.floor(now.getUTCMinutes() / 10) % 3;
  if (slot === 0) {
    await retryFailed(nd);
    await recoverOrphans(ingestDeps(d, cfg), 2);
    return;
  }
  if (slot === 1) {
    for (const s of await sourceStatuses(d.db, cfg, now)) {
      if (s.state !== "stale") continue;
      const text = s.source === "gmail"
        ? `⚠️ Gmail sync hasn't checked in since ${s.lastSeenAt ?? "ever"}. Card spending may be missing from totals. Check the Apps Script triggers.`
        : `⚠️ No bank SMS forwarded since ${s.lastEventAt}. That's unusual for you — is the iPhone Shortcut automation still on? UPI spending may be missing.`;
      await notifyOnce(nd, `stale:${s.source}:${today}`, "stale_source", { level: "loud", text });
    }
    const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
    await d.db.run("UPDATE import_jobs SET status='cancelled', content=NULL WHERE status IN ('needs_account','preview') AND created_at < ?", dayAgo);
    const days = Number(d.env.RAW_RETENTION_DAYS ?? "400");
    await d.db.run("UPDATE raw_events SET body = NULL WHERE body IS NOT NULL AND received_at < ?", new Date(now.getTime() - days * 86_400_000).toISOString());
    return;
  }
  // slot 2: close the previous cycle once the new one has clearly started, and look for new recurring bills (daily).
  const cur = await resolveCycle(d.db, cfg, today);
  // An expected (no salary yet) boundary can still move while the salary window is open, including on its
  // last day, so only review it once the window has fully passed; otherwise a late salary means a second review.
  if (cur.startSource === "salary" || diffDays(today, cur.start) > cfg.salaryWindowDays) {
    const prevStart = addDays(cur.start, -1);
    const seen = await d.db.first("SELECT 1 AS x FROM notification_events WHERE dedupe_key = ?", `cycle-review:${cur.start}`);
    const prev = await resolveCycle(d.db, cfg, prevStart);
    const any = await d.db.first("SELECT 1 AS x FROM transactions WHERE status != 'void' AND txn_date BETWEEN ? AND ? LIMIT 1", prev.start, prev.end);
    if (!seen && any) {
      await notifyOnce(nd, `cycle-review:${cur.start}`, "cycle_review", { level: "quiet", text: await cycleReviewText(d.db, cfg, prevStart, today) });
      return;
    }
  }
  if (await d.db.first("SELECT 1 AS x FROM settings WHERE key = 'lastBillScan' AND value = ?", JSON.stringify(today))) return;
  await d.db.run("INSERT INTO settings (key, value) VALUES ('lastBillScan', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(today));
  for (const p of await detectRecurring(d.db, today)) {
    const id = d.newId();
    await addObligation(d.db, { id, name: p.name, pattern: p.pattern, amount_paise: p.amountPaise, due_day: p.dueDay, kind: p.kind,
      counts_in_limit: p.kind === "sip" ? 0 : 1, status: "proposed", created_from: "detected" }, now.toISOString());
    await notifyOnce(nd, `bill-proposal:${id}`, "bill_proposal", {
      level: "quiet",
      text: `🔁 ${p.name} looks like a monthly ${p.kind === "sip" ? "investment" : "bill"}: ~${formatPaise(p.amountPaise)} around the ${ordinal(p.dueDay)} (seen ${p.months} months).\nTrack it, so it's set aside from Safe to Spend until paid?`,
      buttons: [[{ text: "Yes, track it", data: `oby:${id}` }, { text: "No", data: `obn:${id}` }]],
    });
  }
}
