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
