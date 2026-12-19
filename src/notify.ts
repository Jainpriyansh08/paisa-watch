import { outflowEffect } from "./classify";
import type { CycleSummary } from "./budget";
import type { Config } from "./config";
import type { Db } from "./db";
import { formatPaise } from "./money";
import { CATEGORY_MENU } from "./categorise";
import { sendTelegram, type FetchFn, type Keyboard } from "./telegram";
import { sendPush, toPushMessage, type VapidKeys } from "./webpush";
import type { Direction, Kind } from "./types";

export interface AlertTxn { id: string; kind: Kind; direction: Direction; amountPaise: number; merchant: string | null; category: string; needsReview: boolean }
export interface Alert {
  level: "quiet" | "loud"; text: string; buttons?: Keyboard;
  /** Dashboard screen a notification opens, e.g. "#/review". */
  url?: string;
}

/** Category picker for a transaction, two buttons per row. */
export function categoryKeyboard(txnId: string): Keyboard {
  const kb: Keyboard = [];
  CATEGORY_MENU.forEach((c, i) => {
    if (i % 2 === 0) kb.push([]);
    kb[kb.length - 1]!.push({ text: c.label, data: `c:${txnId}:${i}` });
  });
  return kb;
}

/**
 * Before the limit: one quiet line per payment, loud when a plan threshold or a category cap is crossed.
 * After the limit — spending over the plan, or Safe to Spend used up by upcoming bills — every qualifying
 * payment is loud. Strict category caps behave the same way per category. Forecasts are labelled estimates.
 */
export function buildTxnAlert(t: AlertTxn, s: CycleSummary, cfg: Config): Alert | null {
  const a = txnAlert(t, s, cfg);
  return a && { ...a, url: t.needsReview ? "#/review" : `#/txn?id=${encodeURIComponent(t.id)}` };
}

function txnAlert(t: AlertTxn, s: CycleSummary, cfg: Config): Alert | null {
  const effect = outflowEffect(t.kind, t.direction, t.amountPaise);
  const where = t.merchant ?? "unknown payee";
  const after = s.outflowPaise, before = after - effect, limit = s.limitPaise;
  const flag = t.needsReview ? "\n⚠️ Possible duplicate — check /review." : "";

  if (t.kind === "income") return { level: "quiet", text: `💰 ${formatPaise(t.amountPaise)} received${t.merchant ? ` from ${t.merchant}` : ""} (${t.category}).` };
  if (effect === 0) return null; // transfers, card bill payments, investments: no live ping
  if (effect < 0) {
    return { level: "quiet", text: `↩️ ${formatPaise(t.amountPaise)} refund · ${where}\nCycle spend now ${formatPaise(after)} / ${formatPaise(limit)}.${flag}` };
  }
  const head = `${formatPaise(t.amountPaise)} · ${where} (${t.category})`;
  const buttons: Keyboard = t.category === "Uncategorised" ? categoryKeyboard(t.id) : [[{ text: "✏️ Change category", data: `e:${t.id}` }]];
  const totals = `Cycle spend: ${formatPaise(after)} / ${formatPaise(limit)}`;

  // Category cap for this payment's category.
  const cap = s.caps.find((c) => c.category.toLowerCase() === t.category.toLowerCase());
  let capLine = "", capLoud = false;
  if (cap) {
    const capBefore = cap.spentPaise - effect;
    const over = cap.spentPaise - cap.limitPaise;
    capLine = over > 0
      ? `\n${cap.category}: ${formatPaise(cap.spentPaise)} / ${formatPaise(cap.limitPaise)} — ${formatPaise(over)} over its cap`
      : `\n${cap.category}: ${formatPaise(cap.spentPaise)} / ${formatPaise(cap.limitPaise)}`;
    const crossedWarn = capBefore < cap.limitPaise * cfg.categoryWarnAt && cap.spentPaise >= cap.limitPaise * cfg.categoryWarnAt;
    capLoud = crossedWarn || (over > 0 && (cap.strict || capBefore <= cap.limitPaise));
  }

  const bills = s.unpaidBillsPaise ? ` (after ${formatPaise(s.unpaidBillsPaise)} of bills still due)` : "";
  if (after > limit) {
    return { level: "loud", text: `🔴 ${head}\n${totals}\nYou're ${formatPaise(after - limit)} over your plan, ${s.daysLeft} day(s) before salary.${capLine}${flag}`, buttons };
  }
  if (s.safeToSpendPaise < 0) {
    return { level: "loud", text: `🔴 ${head}\n${totals}\nSafe to spend is used up: you're ${formatPaise(-s.safeToSpendPaise)} short of covering the bills still due (${formatPaise(s.unpaidBillsPaise)}).${capLine}${flag}`, buttons };
  }
  const crossed = cfg.thresholds.filter((th) => before < th * limit && after >= th * limit).pop();
  const left = `Safe to spend: ${formatPaise(s.safeToSpendPaise)}${bills} · ~${formatPaise(s.dailyAllowancePaise)}/day for ${s.daysLeft} day(s)`;
  const pace = s.projectedPaise !== null && s.projectedPaise > limit
    ? `\nAt this pace you'd end the cycle near ${formatPaise(s.projectedPaise)} (estimate).` : "";
  if (crossed !== undefined) {
    return { level: "loud", text: `🟠 ${Math.round(crossed * 100)}% of plan used\n${head}\n${totals}\n${left}${pace}${capLine}${flag}`, buttons };
  }
  if (capLoud) {
    return { level: "loud", text: `🟠 ${cap!.category} cap\n${head}${capLine}\n${left}${flag}`, buttons };
  }
  return { level: "quiet", text: `${head}\n${left}${pace}${capLine}${flag}`, buttons };
}

export interface NotifyDeps {
  db: Db; fetchFn: FetchFn; now: () => Date; newId: () => string;
  /** iPhone / browser notifications (primary channel). */
  vapid?: VapidKeys;
  /** Optional Telegram bot (legacy channel). */
  token?: string; chatId?: string;
}

/** Queue once per dedupe key, then try to deliver. Safe to call repeatedly. */
export async function notifyOnce(d: NotifyDeps, key: string, kind: string, alert: Alert, txnId: string | null = null): Promise<"sent" | "duplicate" | "failed" | "skipped"> {
  const id = d.newId();
  const ins = await d.db.run(
    `INSERT INTO notification_events (id, dedupe_key, transaction_id, kind, level, text, markup, url, status, created_at) VALUES (?,?,?,?,?,?,?,?,'pending',?)
     ON CONFLICT(dedupe_key) DO NOTHING`, id, key, txnId, kind, alert.level, alert.text, alert.buttons ? JSON.stringify(alert.buttons) : null, alert.url ?? null, d.now().toISOString());
  if (ins.changes === 0) return "duplicate";
  return deliver(d, id, alert, kind);
}

async function heartbeat(d: NotifyDeps, source: string, ok: boolean, error: string | null, nowIso: string): Promise<void> {
  if (ok) await d.db.run(`INSERT INTO source_heartbeats (source, last_seen_at, last_event_at) VALUES (?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET last_seen_at=excluded.last_seen_at, last_event_at=excluded.last_event_at`, source, nowIso, nowIso);
  else await d.db.run(`INSERT INTO source_heartbeats (source, last_error, last_error_at) VALUES (?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET last_error=excluded.last_error, last_error_at=excluded.last_error_at`, source, error ?? "unknown", nowIso);
}

/** Sends to every subscribed device (and Telegram, if configured). Delivered if any channel accepted it. */
async function deliver(d: NotifyDeps, id: string, alert: Alert, kind: string): Promise<"sent" | "failed" | "skipped"> {
  const now = d.now(), nowIso = now.toISOString();
  const subs = d.vapid ? await d.db.all<{ endpoint: string; p256dh: string; auth: string }>("SELECT endpoint, p256dh, auth FROM push_subscriptions LIMIT 10") : [];
  const telegram = !!(d.token && d.chatId);
  if (!subs.length && !telegram) {
    await d.db.run("UPDATE notification_events SET status='skipped', last_error='no_device' WHERE id=?", id);
    return "skipped";
  }
  let delivered = false;
  const errors: string[] = [];
  if (subs.length) {
    const msg = toPushMessage(alert.text, alert.level, alert.url ?? "#/", kind === "txn_alert" ? undefined : kind);
    let pushOk = false;
    for (const s of subs) {
      const r = await sendPush(d.fetchFn, s, d.vapid!, msg, now);
      if (r.ok) { pushOk = true; await d.db.run("UPDATE push_subscriptions SET last_ok_at=?, failures=0 WHERE endpoint=?", nowIso, s.endpoint); }
      else if (r.gone) await d.db.run("DELETE FROM push_subscriptions WHERE endpoint=?", s.endpoint); // device unsubscribed / app removed
      else { errors.push(r.error ?? "push failed"); await d.db.run("UPDATE push_subscriptions SET failures=failures+1 WHERE endpoint=?", s.endpoint); }
    }
    if (!pushOk && !errors.length) errors.push("no device is subscribed any more — turn notifications on again in the dashboard");
    delivered ||= pushOk;
    await heartbeat(d, "push", pushOk, errors[0] ?? null, nowIso);
  }
  if (telegram) {
    const r = await sendTelegram(d.fetchFn, d.token!, d.chatId!, alert.text, alert.level === "quiet", alert.buttons);
    if (!r.ok) errors.push(r.error ?? "unknown");
    delivered ||= r.ok;
    await heartbeat(d, "telegram", r.ok, r.error ?? null, nowIso);
  }
  if (delivered) {
    await d.db.run("UPDATE notification_events SET status='sent', attempts=attempts+1, sent_at=?, last_error=NULL WHERE id=?", nowIso, id);
    return "sent";
  }
  await d.db.run("UPDATE notification_events SET status='failed', attempts=attempts+1, last_error=? WHERE id=?", errors.join("; ").slice(0, 300) || "unknown", id);
  return "failed";
}

/** Cron: retry failed deliveries (max 5 attempts, only for alerts younger than 24h). */
export async function retryFailed(d: NotifyDeps): Promise<number> {
  const since = new Date(d.now().getTime() - 86_400_000).toISOString();
  const rows = await d.db.all<{ id: string; kind: string; level: "quiet" | "loud"; text: string; markup: string | null; url: string | null }>(
    "SELECT id, kind, level, text, markup, url FROM notification_events WHERE status='failed' AND attempts < 5 AND created_at >= ? ORDER BY created_at LIMIT 5", since);
  let sent = 0;
  for (const r of rows) {
    const a: Alert = { level: r.level, text: r.text, buttons: r.markup ? JSON.parse(r.markup) : undefined, url: r.url ?? undefined };
    if ((await deliver(d, r.id, a, r.kind)) === "sent") sent++;
  }
  return sent;
}
