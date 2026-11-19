import type { Config } from "./config";
import { cycleFor, daysLeftInclusive, type Cycle } from "./cycle";
import type { Db } from "./db";
import { diffDays } from "./time";

/** SQL for the signed outflow effect of a row; mirrors classify.outflowEffect. Keep the two in sync (tested). */
export const OUTFLOW_SQL = `CASE
  WHEN kind IN ('expense','debt_payment') AND direction = 'debit' THEN amount_paise
  WHEN kind IN ('refund','reversal') AND direction = 'credit' THEN -amount_paise
  ELSE 0 END`;

export interface CycleSummary {
  cycle: Cycle;
  today: string;
  outflowPaise: number;          // expenses + EMIs − refunds
  limitPaise: number;
  remainingPaise: number;        // may be negative
  daysLeft: number;              // including today
  dailyAllowancePaise: number;   // remaining / daysLeft, floored at 0
  projectedPaise: number | null; // naive straight-line estimate; null in the first 3 days
  incomePaise: number;
  investedPaise: number;
  cardSettledPaise: number;
  byCategory: Array<{ bucket: string; category: string; paise: number; count: number }>;
  openReview: number;
}

export async function outflowBetween(db: Db, start: string, end: string): Promise<number> {
  const r = await db.first<{ s: number | null }>(
    `SELECT SUM(${OUTFLOW_SQL}) AS s FROM transactions WHERE status != 'void' AND txn_date BETWEEN ? AND ?`, start, end);
  return r?.s ?? 0;
}

export async function cycleSummary(db: Db, cfg: Config, today: string): Promise<CycleSummary> {
  const cycle = cycleFor(today, cfg);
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
  const review = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM review_items WHERE status = 'open'");
  const daysLeft = daysLeftInclusive(today, cycle);
  const remainingPaise = cfg.cycleLimitPaise - outflowPaise;
  const elapsed = diffDays(today, cycle.start) + 1;
  const total = diffDays(cycle.end, cycle.start) + 1;
  return {
    cycle, today, outflowPaise, limitPaise: cfg.cycleLimitPaise, remainingPaise, daysLeft,
    dailyAllowancePaise: Math.max(0, Math.floor(remainingPaise / daysLeft)),
    projectedPaise: elapsed >= 4 ? Math.round((outflowPaise / elapsed) * total) : null,
    incomePaise: sums?.income ?? 0, investedPaise: sums?.invested ?? 0, cardSettledPaise: sums?.settled ?? 0,
    byCategory, openReview: review?.n ?? 0,
  };
}
