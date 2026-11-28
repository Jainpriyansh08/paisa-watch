import { outflowEffect } from "./classify";
import type { CycleSummary } from "./budget";
import type { Config } from "./config";
import type { Db } from "./db";
import { formatPaise } from "./money";
import { CATEGORY_MENU } from "./categorise";
import { sendTelegram, type FetchFn, type Keyboard } from "./telegram";
import type { Direction, Kind } from "./types";

export interface AlertTxn { id: string; kind: Kind; direction: Direction; amountPaise: number; merchant: string | null; category: string; needsReview: boolean }
export interface Alert { level: "quiet" | "loud"; text: string; buttons?: Keyboard }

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

export interface NotifyDeps { db: Db; fetchFn: FetchFn; token?: string; chatId?: string; now: () => Date; newId: () => string }

/** Queue once per dedupe key, then try to deliver. Safe to call repeatedly. */
export async function notifyOnce(d: NotifyDeps, key: string, kind: string, alert: Alert, txnId: string | null = null): Promise<"sent" | "duplicate" | "failed" | "skipped"> {
  const id = d.newId();
  const ins = await d.db.run(
    `INSERT INTO notification_events (id, dedupe_key, transaction_id, kind, level, text, markup, status, created_at) VALUES (?,?,?,?,?,?,?,'pending',?)
     ON CONFLICT(dedupe_key) DO NOTHING`, id, key, txnId, kind, alert.level, alert.text, alert.buttons ? JSON.stringify(alert.buttons) : null, d.now().toISOString());
  if (ins.changes === 0) return "duplicate";
  return deliver(d, id, alert);
}

async function deliver(d: NotifyDeps, id: string, alert: Alert): Promise<"sent" | "failed" | "skipped"> {
  if (!d.token || !d.chatId) {
    await d.db.run("UPDATE notification_events SET status='skipped', last_error='telegram_not_configured' WHERE id=?", id);
    return "skipped";
  }
  const r = await sendTelegram(d.fetchFn, d.token, d.chatId, alert.text, alert.level === "quiet", alert.buttons);
  const nowIso = d.now().toISOString();
  if (r.ok) {
    await d.db.run("UPDATE notification_events SET status='sent', attempts=attempts+1, sent_at=?, last_error=NULL WHERE id=?", nowIso, id);
    await d.db.run(`INSERT INTO source_heartbeats (source, last_seen_at, last_event_at) VALUES ('telegram', ?, ?)
      ON CONFLICT(source) DO UPDATE SET last_seen_at=excluded.last_seen_at, last_event_at=excluded.last_event_at`, nowIso, nowIso);
    return "sent";
  }
  await d.db.run("UPDATE notification_events SET status='failed', attempts=attempts+1, last_error=? WHERE id=?", r.error ?? "unknown", id);
  await d.db.run(`INSERT INTO source_heartbeats (source, last_error, last_error_at) VALUES ('telegram', ?, ?)
    ON CONFLICT(source) DO UPDATE SET last_error=excluded.last_error, last_error_at=excluded.last_error_at`, r.error ?? "unknown", nowIso);
  return "failed";
}

/** Cron: retry failed deliveries (max 5 attempts, only for alerts younger than 24h). */
export async function retryFailed(d: NotifyDeps): Promise<number> {
  const since = new Date(d.now().getTime() - 86_400_000).toISOString();
  const rows = await d.db.all<{ id: string; level: "quiet" | "loud"; text: string; markup: string | null }>(
    "SELECT id, level, text, markup FROM notification_events WHERE status='failed' AND attempts < 5 AND created_at >= ? ORDER BY created_at LIMIT 5", since);
  let sent = 0;
  for (const r of rows) if ((await deliver(d, r.id, { level: r.level, text: r.text, buttons: r.markup ? JSON.parse(r.markup) : undefined })) === "sent") sent++;
  return sent;
}
