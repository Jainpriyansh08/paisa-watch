import type { Config } from "./config";
import { addDays, daysInMonth, diffDays } from "./time";

export interface Cycle { start: string; end: string; label: string }

function anchor(y: number, m: number, cfg: Pick<Config, "salaryDay" | "shortMonthRule">): string {
  const dim = daysInMonth(y, m);
  if (cfg.salaryDay <= dim) return `${y}-${String(m).padStart(2, "0")}-${String(cfg.salaryDay).padStart(2, "0")}`;
  if (cfg.shortMonthRule === "last_day") return `${y}-${String(m).padStart(2, "0")}-${String(dim).padStart(2, "0")}`;
  const ny = m === 12 ? y + 1 : y, nm = m === 12 ? 1 : m + 1;
  return `${ny}-${String(nm).padStart(2, "0")}-01`;
}

/** The salary cycle containing `date`: [start, end] inclusive, start = expected salary date. */
export function cycleFor(date: string, cfg: Pick<Config, "salaryDay" | "shortMonthRule">): Cycle {
  let y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7));
  // Anchors are monotonic; walk back until one is <= date.
  let a = anchor(y, m, cfg);
  while (a > date) { m -= 1; if (m === 0) { m = 12; y -= 1; } a = anchor(y, m, cfg); }
  let ny = y, nm = m + 1; if (nm === 13) { nm = 1; ny += 1; }
  let next = anchor(ny, nm, cfg);
  if (next === a) { nm += 1; if (nm === 13) { nm = 1; ny += 1; } next = anchor(ny, nm, cfg); }
  const end = addDays(next, -1);
  const fmt = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
  return { start: a, end, label: `${fmt(a)} – ${fmt(end)}` };
}

export function daysLeftInclusive(today: string, cycle: Cycle): number {
  return Math.max(1, diffDays(cycle.end, today) + 1);
}

export interface ResolvedCycle extends Cycle { startSource: "salary" | "expected" }

const fmtDay = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });

/**
 * The salary cycle containing `date`, using the *actual* salary credit when one landed within
 * ±salaryWindowDays of the expected date. Early salary starts the new cycle early; late salary keeps
 * the old cycle open until it arrives (days in between are re-assigned once it does).
 * Until the next salary arrives, the end date is the expected one.
 */
export async function resolveCycle(
  db: { all<T>(sql: string, ...p: unknown[]): Promise<T[]> },
  cfg: Pick<Config, "salaryDay" | "shortMonthRule" | "salaryWindowDays">,
  date: string,
): Promise<ResolvedCycle> {
  const w = cfg.salaryWindowDays;
  const cur = cycleFor(date, cfg);
  const prev = cycleFor(addDays(cur.start, -1), cfg);
  const next = cycleFor(addDays(cur.end, 1), cfg);
  const after = cycleFor(addDays(next.end, 1), cfg);
  const salaries = (await db.all<{ txn_date: string }>(
    `SELECT DISTINCT txn_date FROM transactions WHERE kind = 'income' AND category = 'Salary' AND status != 'void'
       AND txn_date BETWEEN ? AND ? ORDER BY txn_date`, addDays(prev.start, -w), addDays(next.start, w))).map((r) => r.txn_date);
  const actual = (expected: string) => salaries.find((d) => Math.abs(diffDays(d, expected)) <= w) ?? null;

  const b = [prev.start, cur.start, next.start].map((e) => ({ at: actual(e) ?? e, src: actual(e) ? "salary" as const : "expected" as const }));
  const bounds = [...b, { at: after.start, src: "expected" as const }];
  for (let i = bounds.length - 2; i >= 0; i--) {
    if (date >= bounds[i]!.at) {
      const start = bounds[i]!.at, end = addDays(bounds[i + 1]!.at, -1);
      return { start, end, label: `${fmtDay(start)} – ${fmtDay(end)}`, startSource: bounds[i]!.src };
    }
  }
  return { ...prev, startSource: "expected" };
}
