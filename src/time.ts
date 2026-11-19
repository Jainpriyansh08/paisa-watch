/** All business dates are Asia/Kolkata (UTC+05:30, no DST). Dates are "YYYY-MM-DD" strings. */
const IST_OFFSET_MS = 330 * 60 * 1000;

export function istDate(d: Date = new Date()): string {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export function istTime(d: Date = new Date()): string {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(11, 19);
}

const MONTHS: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

function iso(y: number, m: number, d: number): string {
  if (y < 100) y += 2000;
  if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) throw new Error(`Invalid date ${y}-${m}-${d}`);
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** Parses the date formats Indian banks use: "19 NOV 2026", "19Nov26", "19-Nov-26", "07-11-2026", "01/11/26". */
export function parseBankDate(s: string): string {
  const t = s.trim();
  let m = /^(\d{1,2})[\s-]?([A-Za-z]{3})[a-z]*[\s-]?(\d{2}|\d{4})$/.exec(t);
  if (m) {
    const mon = MONTHS[m[2]!.toUpperCase()];
    if (!mon) throw new Error(`Unknown month in "${s}"`);
    return iso(Number(m[3]), mon, Number(m[1]));
  }
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(t); // Indian order: day-month-year
  if (m) return iso(Number(m[3]), Number(m[2]), Number(m[1]));
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (m) return iso(Number(m[1]), Number(m[2]), Number(m[3]));
  throw new Error(`Unparseable date: "${s}"`);
}

export function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function addDays(date: string, n: number): string {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function diffDays(a: string, b: string): number {
  return Math.round((Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / 86_400_000);
}
