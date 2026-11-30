import type { Config } from "./config";
import { stmt, type Db } from "./db";

interface T { id: string; account_id: string; direction: string; amount_paise: number; txn_date: string; kind: string; category: string; category_source: string; pair_txn_id: string | null; acct_kind: string }

const LOAD = `SELECT t.id, t.account_id, t.direction, t.amount_paise, t.txn_date, t.kind, t.category, t.category_source, t.pair_txn_id, a.kind AS acct_kind
  FROM transactions t JOIN accounts a ON a.id = t.account_id`;

/**
 * Money moving between your own savings accounts shows up twice (debit here, credit there).
 * Certain pairs (one leg already known to be a transfer) are linked automatically and both legs
 * become 'transfer'; uncertain pairs (an unknown debit + a non-salary credit) go to review.
 */
export async function pairTransfers(db: Db, _cfg: Config, txnId: string, deps: { now: () => Date; newId: () => string }): Promise<void> {
  const t = await db.first<T>(`${LOAD} WHERE t.id = ?`, txnId);
  if (!t || t.acct_kind !== "savings" || t.pair_txn_id) return;
  const nowIso = deps.now().toISOString();
  const otherDirection = t.direction === "debit" ? "credit" : "debit";
  const candidates = await db.all<T>(
    `${LOAD} WHERE a.kind = 'savings' AND t.account_id != ? AND t.direction = ? AND t.amount_paise = ?
       AND t.pair_txn_id IS NULL AND t.status != 'void' AND t.txn_date BETWEEN date(?, '-1 day') AND date(?, '+1 day')
     ORDER BY abs(julianday(t.txn_date) - julianday(?)), t.first_seen_at`,
    t.account_id, otherDirection, t.amount_paise, t.txn_date, t.txn_date, t.txn_date);
  if (!candidates.length) return;

  // A credit only *guessed* to be salary (by size) can still turn out to be your own transfer arriving first.
  const isNonSalaryIncome = (x: T) => x.kind === "income" && (x.category !== "Salary" || x.category_source === "salary_heuristic");
  const debit = (x: T, y: T) => (x.direction === "debit" ? x : y);
  const credit = (x: T, y: T) => (x.direction === "credit" ? x : y);

  for (const c of candidates) {
    const d = debit(t, c), cr = credit(t, c);
    if (d.kind === "transfer" && (isNonSalaryIncome(cr) || cr.kind === "transfer")) {
      await markPair(db, d.id, cr.id, nowIso, deps.newId);
      return;
    }
  }
  const c = candidates[0]!;
  const d = debit(t, c), cr = credit(t, c);
  if (d.kind === "expense" && d.category === "Uncategorised" && isNonSalaryIncome(cr)) {
    await db.run(`INSERT INTO review_items (id, transaction_id, reason, candidate_txn_id, created_at) VALUES (?,?,?,?,?)`,
      deps.newId(), d.id, "possible_self_transfer", cr.id, nowIso);
  }
}

export async function markPair(db: Db, debitId: string, creditId: string, nowIso: string, newId: () => string, actor = "system"): Promise<void> {
  const set = (id: string, other: string) => stmt(
    `UPDATE transactions SET kind='transfer', bucket='transfer', category='Own-account transfer', category_source='pairing',
       pair_txn_id=?, updated_at=? WHERE id=?`, other, nowIso, id);
  await db.batch([
    set(debitId, creditId), set(creditId, debitId),
    stmt(`UPDATE review_items SET status='resolved', resolved_at=? WHERE status='open' AND reason='uncategorised' AND transaction_id IN (?, ?)`, nowIso, debitId, creditId),
    stmt(`INSERT INTO audit_log (id, entity, entity_id, action, detail, actor, at) VALUES (?,?,?,?,?,?,?)`,
      newId(), "transaction", debitId, "paired_transfer", JSON.stringify({ creditId }), actor, nowIso),
  ]);
}
