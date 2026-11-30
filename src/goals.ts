import type { Db } from "./db";
import { diffDays } from "./time";

export interface Goal { id: string; name: string; target_paise: number; target_date: string | null; saved_paise: number; pattern: string | null; status: string; created_at: string }
export interface GoalProgress extends Goal { contributedPaise: number; progressPaise: number; remainingPaise: number; monthsLeft: number | null; monthlyNeededPaise: number | null; pct: number }

/**
 * Progress = what you said was already saved + investments/transfers to the goal's payee since the goal was set.
 * Contributions are only counted when a payee pattern is set — otherwise nothing is guessed.
 */
export async function goalProgress(db: Db, today: string): Promise<GoalProgress[]> {
  const goals = await db.all<Goal>("SELECT id, name, target_paise, target_date, saved_paise, pattern, status, created_at FROM goals WHERE status = 'active' ORDER BY target_date IS NULL, target_date, name");
  const out: GoalProgress[] = [];
  for (const g of goals) {
    let contributed = 0;
    if (g.pattern) {
      const r = await db.first<{ s: number | null }>(
        `SELECT SUM(amount_paise) AS s FROM transactions WHERE status != 'void' AND direction = 'debit' AND kind IN ('investment','transfer')
           AND txn_date >= ? AND (upper(COALESCE(merchant,'')) LIKE ? OR upper(COALESCE(merchant_raw,'')) LIKE ?)`,
        g.created_at.slice(0, 10), `%${g.pattern.toUpperCase()}%`, `%${g.pattern.toUpperCase()}%`);
      contributed = r?.s ?? 0;
    }
    const progress = g.saved_paise + contributed;
    const remaining = Math.max(0, g.target_paise - progress);
    const monthsLeft = g.target_date ? Math.max(1, Math.ceil(diffDays(g.target_date, today) / 30.44)) : null;
    out.push({ ...g, contributedPaise: contributed, progressPaise: progress, remainingPaise: remaining, monthsLeft,
      monthlyNeededPaise: monthsLeft ? Math.ceil(remaining / monthsLeft / 100) * 100 : null,
      pct: Math.min(100, Math.round((progress / g.target_paise) * 100)) });
  }
  return out;
}

/** "2027-06" / "jun 2027" / "2027-06-15" → last day of that month (or the date). Null if unparseable or in the past. */
export function parseTargetDate(s: string, today: string): string | null {
  const t = s.trim().toLowerCase();
  const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  let y: number | null = null, m: number | null = null, d: number | null = null;
  let r = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/.exec(t);
  if (r) { y = +r[1]!; m = +r[2]!; d = r[3] ? +r[3] : null; }
  else if ((r = /^([a-z]{3})[a-z]*[\s-]+(\d{4})$/.exec(t)) && months.includes(r[1]!)) { y = +r[2]!; m = months.indexOf(r[1]!) + 1; }
  if (!y || !m || m < 1 || m > 12) return null;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (d !== null && (d < 1 || d > last)) return null;
  const iso = `${y}-${String(m).padStart(2, "0")}-${String(d ?? last).padStart(2, "0")}`;
  return iso > today ? iso : null;
}

export async function addGoal(db: Db, g: { id: string; name: string; targetPaise: number; targetDate: string | null; savedPaise?: number; pattern?: string | null }, nowIso: string): Promise<void> {
  await db.run(`INSERT INTO goals (id, name, target_paise, target_date, saved_paise, pattern, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)`,
    g.id, g.name, g.targetPaise, g.targetDate, g.savedPaise ?? 0, g.pattern?.trim().toUpperCase() || null, nowIso, nowIso);
}
