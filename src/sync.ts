import type { Config } from "./config";
import type { Db } from "./db";
import { sourceStatuses } from "./health";
import { formatPaise } from "./money";

/**
 * Twice-daily sync report: what each pipeline delivered since the last check, and which pipelines are silent.
 * It only counts what is stored; it never estimates amounts.
 */
export async function syncReport(db: Db, cfg: Config, now: Date, sinceIso: string, label: string): Promise<{ text: string; problems: number }> {
  const txns = await db.all<{ kind: string; direction: string; n: number; paise: number }>(
    `SELECT a.kind, t.direction, COUNT(*) AS n, SUM(t.amount_paise) AS paise FROM transactions t JOIN accounts a ON a.id = t.account_id
      WHERE t.first_seen_at >= ? AND t.status != 'void' GROUP BY a.kind, t.direction`, sinceIso);
  const inv = await db.first<{ n: number; paise: number | null }>(
    "SELECT COUNT(*) AS n, SUM(amount_paise) AS paise FROM investments WHERE created_at >= ?", sinceIso);
  const unread = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM raw_events WHERE status = 'unparsed' AND body IS NOT NULL");
  const undelivered = await db.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM notification_events WHERE status IN ('failed','skipped') AND created_at >= ?", sinceIso);
  const devices = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM push_subscriptions");
  const statuses = await sourceStatuses(db, cfg, now);

  const get = (kind: string, dir: string) => txns.find((r) => r.kind === kind && r.direction === dir);
  const parts: string[] = [];
  const card = get("credit_card", "debit"), bankOut = get("savings", "debit"), bankIn = get("savings", "credit");
  if (card) parts.push(`${card.n} card payment(s) ${formatPaise(card.paise)}`);
  if (bankOut) parts.push(`${bankOut.n} bank/UPI payment(s) ${formatPaise(bankOut.paise)}`);
  if (bankIn) parts.push(`${bankIn.n} credit(s) ${formatPaise(bankIn.paise)}`);
  if (inv?.n) parts.push(`${inv.n} SIP purchase(s)${inv.paise ? ` ${formatPaise(inv.paise)}` : ""}`);

  const warn: string[] = [];
  const sms = statuses.find((s) => s.source === "sms");
  if (sms?.state === "never") warn.push("No bank SMS has ever arrived, so Google Pay / UPI payments from SBI and IDFC aren't recorded. Finish the iPhone Shortcut (More → Status).");
  else if (sms?.state === "stale") warn.push(`No bank SMS since ${sms.lastEventAt?.slice(0, 10)}. Is the Shortcut automation still on?`);
  const gmail = statuses.find((s) => s.source === "gmail");
  if (gmail && gmail.state !== "ok") warn.push(`Gmail sync is ${gmail.state === "never" ? "not connected" : gmail.state}: card and SIP emails may be missing.`);
  if ((unread?.n ?? 0) > 0) warn.push(`${unread!.n} message(s) couldn't be read. Open More → Status → Re-read.`);
  if ((devices?.n ?? 0) === 0) warn.push("No phone is subscribed to notifications. Open Paisa from the Home Screen to turn them back on.");
  else if ((undelivered?.n ?? 0) > 0) warn.push(`${undelivered!.n} notification(s) failed to deliver since the last check.`);

  const text = [`🔄 Sync check (${label})`, parts.length ? `New since last check: ${parts.join(", ")}.` : "Nothing new since the last check.",
    ...warn.map((w) => `⚠️ ${w}`)].join("\n");
  return { text, problems: warn.length };
}
