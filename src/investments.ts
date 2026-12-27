import { stmt, type Db } from "./db";
import { addDays } from "./time";
import type { ParsedInvestment } from "./types";

const STOP = new Set(["fund", "direct", "plan", "growth", "option", "regular", "idcw", "tax", "saver", "scheme", "the", "of"]);

/** "Quant ELSS Tax Saver Growth Option Direct Plan" and "quant ELSS Tax Saver Fund - Direct Plan" → "quantelss". */
export function fundKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w && !STOP.has(w)).join("");
}

/**
 * One SIP often produces two emails (the platform's payment mail and the fund house's allotment mail).
 * They are merged into one row: same scheme, a different platform, on the same day (or one day apart),
 * and matching amounts when both state one. Two mails from the same platform are always two purchases
 * (daily SIPs), so they never merge.
 */
export async function recordInvestment(deps: { db: Db; now: () => Date; newId: () => string }, rawEventId: string, inv: ParsedInvestment): Promise<{ id: string; merged: boolean }> {
  const { db } = deps;
  const nowIso = deps.now().toISOString();
  const key = fundKey(inv.fund);
  const rows = await db.all<{ id: string; txn_date: string; amount_paise: number | null; platforms: string }>(
    "SELECT id, txn_date, amount_paise, platforms FROM investments WHERE fund_key = ? AND txn_date BETWEEN ? AND ?",
    key, addDays(inv.txnDate, -1), addDays(inv.txnDate, 1));
  const fits = rows.filter((r) => !r.platforms.split(",").includes(inv.platform)
    && (r.amount_paise === null || inv.amountPaise === null || Math.abs(r.amount_paise - inv.amountPaise) <= 100))
    .sort((a, b) => Math.abs(Date.parse(a.txn_date) - Date.parse(inv.txnDate)) - Math.abs(Date.parse(b.txn_date) - Date.parse(inv.txnDate)));
  const hit = fits[0];
  if (hit) {
    await db.batch([
      // The platform's amount (what left the bank) wins over the fund house's (after stamp duty) — keep the larger.
      stmt(`UPDATE investments SET amount_paise = CASE WHEN amount_paise IS NULL THEN ? WHEN ? IS NULL THEN amount_paise ELSE MAX(amount_paise, ?) END,
              platforms = platforms || ',' || ?, folio = COALESCE(folio, ?), bank_mask = COALESCE(bank_mask, ?), updated_at = ? WHERE id = ?`,
        inv.amountPaise, inv.amountPaise, inv.amountPaise, inv.platform, inv.folio, inv.bankMask, nowIso, hit.id),
      stmt("INSERT INTO investment_sources (raw_event_id, investment_id, created_at) VALUES (?,?,?) ON CONFLICT(raw_event_id) DO NOTHING", rawEventId, hit.id, nowIso),
    ]);
    return { id: hit.id, merged: true };
  }
  const id = deps.newId();
  await db.batch([
    stmt(`INSERT INTO investments (id, fund, fund_key, amount_paise, txn_date, platforms, folio, bank_mask, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      id, inv.fund, key, inv.amountPaise, inv.txnDate, inv.platform, inv.folio, inv.bankMask, nowIso, nowIso),
    stmt("INSERT INTO investment_sources (raw_event_id, investment_id, created_at) VALUES (?,?,?) ON CONFLICT(raw_event_id) DO NOTHING", rawEventId, id, nowIso),
  ]);
  return { id, merged: false };
}

export interface InvestmentSummary {
  from: string; to: string;
  totalPaise: number;           // purchases with a known amount
  unknownAmount: number;        // purchases whose amount no email stated yet
  byFund: Array<{ fund: string; paise: number; count: number; lastDate: string }>;
}

export async function investmentSummary(db: Db, from: string, to: string): Promise<InvestmentSummary> {
  const rows = await db.all<{ fund_key: string; fund: string; paise: number; count: number; unknown: number; last: string }>(
    `SELECT fund_key, MAX(fund) AS fund, COALESCE(SUM(amount_paise), 0) AS paise, COUNT(*) AS count,
            SUM(CASE WHEN amount_paise IS NULL THEN 1 ELSE 0 END) AS unknown, MAX(txn_date) AS last
       FROM investments WHERE txn_date BETWEEN ? AND ? GROUP BY fund_key ORDER BY paise DESC`, from, to);
  return {
    from, to,
    totalPaise: rows.reduce((s, r) => s + r.paise, 0),
    unknownAmount: rows.reduce((s, r) => s + r.unknown, 0),
    byFund: rows.map((r) => ({ fund: r.fund, paise: r.paise, count: r.count, lastDate: r.last })),
  };
}
