import type { Config } from "./config";
import { resolveCycle, type ResolvedCycle } from "./cycle";
import type { Db } from "./db";
import { obligationStatus, type ObligationStatus } from "./obligations";
import { diffDays } from "./time";

/** SQL for the signed outflow effect of a row; mirrors classify.outflowEffect. Keep the two in sync (tested). */
export const OUTFLOW_SQL = `CASE
  WHEN kind IN ('expense','debt_payment') AND direction = 'debit' THEN amount_paise
  WHEN kind IN ('refund','reversal') AND direction = 'credit' THEN -amount_paise
  ELSE 0 END`;

export interface CategoryCap { category: string; limitPaise: number; spentPaise: number; strict: boolean }

export interface CycleSummary {
  cycle: ResolvedCycle;
  today: string;
  outflowPaise: number;          // expenses + EMIs − refunds so far
  limitPaise: number;
  remainingPaise: number;        // limit − outflow (may be negative)
  /** Bills (counted in the plan) not yet paid this cycle. */
  unpaidBillsPaise: number;
  bufferPaise: number;
  /** limit − outflow − unpaid bills − buffer. The number to live by. May be negative. */
  safeToSpendPaise: number;
  daysLeft: number;              // including today
  dailyAllowancePaise: number;   // max(0, safe / daysLeft)
  /** Estimate: spent + unpaid bills + current everyday pace × remaining days. Null in the first 3 days. */
  projectedPaise: number | null;
  incomePaise: number;
  investedPaise: number;
  cardSettledPaise: number;
  byCategory: Array<{ bucket: string; category: string; paise: number; count: number }>;
  bills: ObligationStatus[];
  caps: CategoryCap[];
  openReview: number;
}

export async function outflowBetween(db: Db, start: string, end: string): Promise<number> {
  const r = await db.first<{ s: number | null }>(
    `SELECT SUM(${OUTFLOW_SQL}) AS s FROM transactions WHERE status != 'void' AND txn_date BETWEEN ? AND ?`, start, end);
  return r?.s ?? 0;
}

export async function cycleSummary(db: Db, cfg: Config, today: string, at?: string): Promise<CycleSummary> {
  const cycle = await resolveCycle(db, cfg, at ?? today);
  const outflowPaise = await outflowBetween(db, cycle.start, cycle.end);
  const sums = await db.first<{ income: number | null; invested: number | null; settled: number | null }>(
    `SELECT SUM(CASE WHEN kind='income' THEN amount_paise END) AS income,
            SUM(CASE WHEN kind='investment' AND direction='debit' THEN amount_paise END) AS invested,
            SUM(CASE WHEN kind='card_settlement' AND direction='credit' THEN amount_paise END) AS settled
       FROM transactions WHERE status != 'void' AND txn_date BETWEEN ? AND ?`, cycle.start, cycle.end);
  const byCategory = await db.all<{ bucket: string; category: string; paise: number; count: number }>(
    `SELECT bucket, category, SUM(${OUTFLOW_SQL}) AS paise, COUNT(*) AS count FROM transactions
      WHERE status != 'void' AND txn_date BETWEEN ? AND ? GROUP BY bucket, category HAVING paise != 0 ORDER BY paise DESC`,
    cycle.start, cycle.end);
  const capRows = await db.all<{ category: string; limit_paise: number; strict: number }>("SELECT category, limit_paise, strict FROM category_budgets");
  const review = await db.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM review_items r JOIN transactions t ON t.id = r.transaction_id WHERE r.status = 'open' AND t.status != 'void'");
  const bills = await obligationStatus(db, cycle.start, cycle.end);

  const unpaidBillsPaise = bills.filter((b) => b.counts_in_limit && !b.paidTxnId).reduce((a, b) => a + b.amount_paise, 0);
  const paidBillsPaise = bills.filter((b) => b.counts_in_limit && b.paidTxnId).reduce((a, b) => a + (b.paidPaise ?? 0), 0);
  const daysLeft = Math.max(1, diffDays(cycle.end, today) + 1);
  const remainingPaise = cfg.cycleLimitPaise - outflowPaise;
  const safeToSpendPaise = remainingPaise - unpaidBillsPaise - cfg.bufferPaise;
  const elapsed = Math.max(1, diffDays(today, cycle.start) + 1);
  const everyday = outflowPaise - paidBillsPaise;
  const caps = capRows.map((c) => ({
    category: c.category, limitPaise: c.limit_paise, strict: !!c.strict,
    spentPaise: byCategory.filter((x) => x.category.toLowerCase() === c.category.toLowerCase()).reduce((a, x) => a + x.paise, 0),
  }));
  return {
    cycle, today, outflowPaise, limitPaise: cfg.cycleLimitPaise, remainingPaise, unpaidBillsPaise, bufferPaise: cfg.bufferPaise,
    safeToSpendPaise, daysLeft, dailyAllowancePaise: Math.max(0, Math.floor(safeToSpendPaise / daysLeft / 100) * 100), // whole rupees
    projectedPaise: elapsed >= 4 ? Math.round(outflowPaise + unpaidBillsPaise + (everyday / elapsed) * Math.max(0, daysLeft - 1)) : null,
    incomePaise: sums?.income ?? 0, investedPaise: sums?.invested ?? 0, cardSettledPaise: sums?.settled ?? 0,
    byCategory, bills, caps, openReview: review?.n ?? 0,
  };
}
