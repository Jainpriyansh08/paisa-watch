import { GENERIC_MERCHANTS } from "./categorise";
import type { Db } from "./db";
import { addDays } from "./time";
import { containsTerm } from "./text";

export type ObligationKind = "rent" | "emi" | "subscription" | "utility" | "insurance" | "sip" | "bill";

export interface Obligation {
  id: string; name: string; pattern: string; amount_paise: number; tolerance_pct: number; due_day: number | null;
  kind: ObligationKind; counts_in_limit: number; status: "proposed" | "active" | "dismissed";
}

export interface ObligationStatus extends Obligation { paidTxnId: string | null; paidPaise: number | null; paidDate: string | null }

interface DebitRow { id: string; merchant: string | null; merchant_raw: string | null; amount_paise: number; txn_date: string; category: string }

/** A bill can also be recognised by the category its payment landed in (EMIs/rent often arrive without a payee name). */
const CATEGORY_FOR: Partial<Record<ObligationKind, string>> = { rent: "Rent", emi: "Loan EMI", subscription: "Subscriptions", utility: "Utilities", sip: "Investments" };

export async function activeObligations(db: Db): Promise<Obligation[]> {
  return db.all<Obligation>("SELECT * FROM obligations WHERE status = 'active' ORDER BY due_day, name");
}

const fits = (o: Obligation, t: DebitRow) =>
  (containsTerm(t.merchant ?? "", o.pattern) || containsTerm(t.merchant_raw ?? "", o.pattern)
    || (!t.merchant && CATEGORY_FOR[o.kind] !== undefined && t.category === CATEGORY_FOR[o.kind]))
  && Math.abs(t.amount_paise - o.amount_paise) <= Math.round(o.amount_paise * o.tolerance_pct / 100);

/**
 * Which bills were already paid in [start, end]. Each payment satisfies at most one bill and each bill
 * takes at most one payment, so two bills from the same payee (or a bill paid twice) are never conflated.
 */
export async function obligationStatus(db: Db, start: string, end: string): Promise<ObligationStatus[]> {
  const obs = await activeObligations(db);
  if (!obs.length) return [];
  const debits = await db.all<DebitRow>(
    `SELECT id, merchant, merchant_raw, amount_paise, txn_date, category FROM transactions
      WHERE direction = 'debit' AND status != 'void' AND kind IN ('expense','debt_payment','investment')
        AND txn_date BETWEEN ? AND ? ORDER BY txn_date, first_seen_at`, start, end);
  const used = new Set<string>();
  return obs.map((o) => {
    // Closest amount wins, so a ₹40,000 rent isn't satisfied by a ₹38,000 one when both exist.
    const t = debits.filter((x) => !used.has(x.id) && fits(o, x)).sort((a, b) => Math.abs(a.amount_paise - o.amount_paise) - Math.abs(b.amount_paise - o.amount_paise))[0];
    if (t) used.add(t.id);
    return { ...o, paidTxnId: t?.id ?? null, paidPaise: t?.amount_paise ?? null, paidDate: t?.txn_date ?? null };
  });
}

export async function addObligation(db: Db, o: Omit<Obligation, "status" | "tolerance_pct"> & { tolerance_pct?: number; status?: Obligation["status"]; created_from: "user" | "detected" }, nowIso: string): Promise<void> {
  await db.run(
    `INSERT INTO obligations (id, name, pattern, amount_paise, tolerance_pct, due_day, kind, counts_in_limit, status, created_from, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    o.id, o.name, o.pattern, o.amount_paise, o.tolerance_pct ?? 15, o.due_day, o.kind, o.counts_in_limit, o.status ?? "active", o.created_from, nowIso);
}

export async function setObligationStatus(db: Db, id: string, status: Obligation["status"]): Promise<boolean> {
  return (await db.run("UPDATE obligations SET status = ? WHERE id = ? AND status != ?", status, id, status)).changes > 0;
}

function kindFor(category: string, txnKind: string): ObligationKind {
  if (txnKind === "investment") return "sip";
  if (txnKind === "debt_payment" || category === "Loan EMI") return "emi";
  if (category === "Rent") return "rent";
  if (category === "Subscriptions") return "subscription";
  if (category === "Utilities") return "utility";
  return "bill";
}

export interface Proposal { name: string; pattern: string; amountPaise: number; dueDay: number; kind: ObligationKind; months: number }

/**
 * Finds payments that look monthly: same payee in at least 2 different months of the last ~100 days,
 * amounts within 15% of each other, and dates within ±6 days of the same day of month.
 * Nothing is tracked until the user confirms a proposal.
 */
export async function detectRecurring(db: Db, today: string): Promise<Proposal[]> {
  const rows = await db.all<{ merchant: string; amount_paise: number; txn_date: string; category: string; kind: string }>(
    `SELECT merchant, amount_paise, txn_date, category, kind FROM transactions
      WHERE direction = 'debit' AND status != 'void' AND kind IN ('expense','debt_payment','investment')
        AND merchant IS NOT NULL AND txn_date BETWEEN ? AND ? ORDER BY txn_date`, addDays(today, -100), today);
  const known = (await db.all<{ pattern: string }>("SELECT pattern FROM obligations")).map((r) => r.pattern.toUpperCase());
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = r.merchant.toUpperCase().replace(/\s+/g, " ").trim();
    if (key.length < 3 || GENERIC_MERCHANTS.test(key)) continue;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const out: Proposal[] = [];
  for (const [key, list] of groups) {
    if (known.some((k) => k === key || containsTerm(key, k))) continue;
    // One representative per month: the payment closest to the group's median amount.
    const amounts = list.map((r) => r.amount_paise).sort((a, b) => a - b);
    const median = amounts[Math.floor(amounts.length / 2)]!;
    const byMonth = new Map<string, (typeof list)[number]>();
    for (const r of list) {
      const m = r.txn_date.slice(0, 7), cur = byMonth.get(m);
      if (!cur || Math.abs(r.amount_paise - median) < Math.abs(cur.amount_paise - median)) byMonth.set(m, r);
    }
    const reps = [...byMonth.values()];
    if (reps.length < 2) continue;
    if (!reps.every((r) => Math.abs(r.amount_paise - median) <= median * 0.15)) continue;
    const days = reps.map((r) => Number(r.txn_date.slice(8, 10)));
    const spread = (a: number, b: number) => Math.min(Math.abs(a - b), 31 - Math.abs(a - b)); // 30th ≈ 1st
    if (!days.every((x) => spread(x, days[0]!) <= 6)) continue;
    // Many payments a month to the same payee (e.g. daily chai) is a habit, not a bill.
    if (list.length > reps.length * 2) continue;
    const last = reps.at(-1)!;
    out.push({ name: list[0]!.merchant, pattern: list[0]!.merchant, amountPaise: median, dueDay: Number(last.txn_date.slice(8, 10)),
      kind: kindFor(last.category, last.kind), months: reps.length });
  }
  return out.sort((a, b) => b.amountPaise - a.amountPaise).slice(0, 3);
}

/** Guess a bill's kind from the name the user typed (affects which category can also pay it, and SIPs = savings). */
export function inferBillKind(name: string): ObligationKind {
  return /rent/i.test(name) ? "rent" : /emi|loan|fibe/i.test(name) ? "emi" : /sip|mutual|zerodha|groww/i.test(name) ? "sip"
    : /netflix|spotify|prime|youtube|hotstar|subscription/i.test(name) ? "subscription" : /insurance|lic/i.test(name) ? "insurance"
    : /electric|bescom|water|gas|broadband|airtel|jio/i.test(name) ? "utility" : "bill";
}
