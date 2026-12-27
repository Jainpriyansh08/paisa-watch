import { CATEGORY_MENU, GENERIC_MERCHANTS } from "./categorise";
import { stmt, type Db } from "./db";
import { processParsed, type Deps } from "./ingest";
import { parseRaw } from "./parsers";
import { markPair } from "./transfers";
import type { Source } from "./types";

type Actor = "user" | "telegram" | "system";
const audit = (deps: { newId: () => string }, entityId: string, action: string, detail: unknown, actor: Actor, at: string) =>
  stmt(`INSERT INTO audit_log (id, entity, entity_id, action, detail, actor, at) VALUES (?,?,?,?,?,?,?)`,
    deps.newId(), "transaction", entityId, action, JSON.stringify(detail), actor, at);

interface Txn { id: string; kind: string; direction: string; merchant: string | null; category: string; bucket: string; status: string; reference: string | null; notes: string | null; account_id: string }
const getTxn = (db: Db, id: string) => db.first<Txn>("SELECT id, kind, direction, merchant, category, bucket, status, reference, notes, account_id FROM transactions WHERE id = ?", id);

/** User picks a category. Changing to/from "own transfer" changes totals, which is the user's explicit choice. */
export async function setCategory(deps: Deps, txnId: string, menuIndex: number, actor: Actor = "telegram"): Promise<{ ok: boolean; label?: string; canMakeRule?: boolean; merchant?: string | null }> {
  const choice = CATEGORY_MENU[menuIndex];
  const t = await getTxn(deps.db, txnId);
  if (!choice || !t || t.status === "void") return { ok: false };
  let kind = t.kind;
  if (choice.kind) kind = choice.kind;
  else if (t.kind === "transfer" && t.direction === "debit") kind = "expense"; // un-marking a transfer
  const now = deps.now().toISOString();
  await deps.db.batch([
    stmt(`UPDATE transactions SET bucket=?, category=?, category_source='user', kind=?, updated_at=? WHERE id=?`, choice.bucket, choice.category, kind, now, txnId),
    stmt(`UPDATE review_items SET status='resolved', resolved_at=? WHERE transaction_id=? AND reason='uncategorised' AND status='open'`, now, txnId),
    audit(deps, txnId, "category_set", { from: { category: t.category, kind: t.kind }, to: { category: choice.category, kind } }, actor, now),
  ]);
  return { ok: true, label: choice.label, merchant: t.merchant, canMakeRule: !!t.merchant && t.merchant.length >= 3 && !GENERIC_MERCHANTS.test(t.merchant) };
}

/** "Always categorise X as Y": creates a rule and applies it to other still-uncategorised rows from the same merchant. */
export async function ruleFromTxn(deps: Deps, txnId: string, menuIndex: number): Promise<{ ok: boolean; applied: number }> {
  const choice = CATEGORY_MENU[menuIndex];
  const t = await getTxn(deps.db, txnId);
  if (!choice || !t?.merchant || GENERIC_MERCHANTS.test(t.merchant)) return { ok: false, applied: 0 };
  const now = deps.now().toISOString();
  await deps.db.run(`INSERT INTO category_rules (id, pattern, bucket, category, kind, priority, created_from, created_at) VALUES (?,?,?,?,?,?,?,?)`,
    deps.newId(), t.merchant, choice.bucket, choice.category, choice.kind ?? null, 50, "correction", now);
  const others = await deps.db.all<{ id: string }>(
    `SELECT id FROM transactions WHERE id != ? AND upper(merchant) = upper(?) AND category_source = 'default' AND status != 'void' LIMIT 8`, txnId, t.merchant);
  for (const o of others) await setCategory(deps, o.id, menuIndex, "system");
  return { ok: true, applied: others.length };
}

interface Review { id: string; transaction_id: string; candidate_txn_id: string | null; reason: string; status: string }
const getReview = (db: Db, id: string) => db.first<Review>("SELECT id, transaction_id, candidate_txn_id, reason, status FROM review_items WHERE id = ?", id);

/** Possible duplicate confirmed as the same payment: move provenance to the original, void the copy. Reversible via unmerge(). */
export async function mergeReview(deps: Deps, reviewId: string): Promise<boolean> {
  const r = await getReview(deps.db, reviewId);
  if (!r || r.status !== "open" || r.reason !== "possible_duplicate" || !r.candidate_txn_id) return false;
  const dup = await getTxn(deps.db, r.transaction_id), keep = await getTxn(deps.db, r.candidate_txn_id);
  if (!dup || !keep || dup.status === "void" || keep.status === "void") return false;
  const moved = (await deps.db.all<{ raw_event_id: string }>("SELECT raw_event_id FROM transaction_sources WHERE transaction_id = ?", dup.id)).map((x) => x.raw_event_id);
  const now = deps.now().toISOString();
  await deps.db.batch([
    // Free the reference first: the unique (account, reference) index also covers void rows.
    stmt(`UPDATE transactions SET status='void', reference=NULL, notes=?, updated_at=? WHERE id=?`,
      JSON.stringify({ merged_into: keep.id, reference: dup.reference, moved }), now, dup.id),
    stmt(`UPDATE transactions SET reference=COALESCE(reference, ?), status=CASE WHEN status='needs_review' THEN 'provisional' ELSE status END, updated_at=? WHERE id=?`,
      dup.reference, now, keep.id),
    stmt(`UPDATE transaction_sources SET transaction_id=?, match_type='manual' WHERE transaction_id=?`, keep.id, dup.id),
    stmt(`UPDATE review_items SET status='resolved', resolved_at=? WHERE transaction_id=? AND status='open'`, now, dup.id),
    audit(deps, dup.id, "merged", { into: keep.id, moved }, "user", now),
  ]);
  return true;
}

export async function unmerge(deps: Deps, txnId: string): Promise<boolean> {
  const t = await getTxn(deps.db, txnId);
  const n = t?.notes ? (JSON.parse(t.notes) as { merged_into?: string; reference?: string | null; moved?: string[] }) : null;
  if (!t || t.status !== "void" || !n?.merged_into || !n.moved?.length) return false;
  const now = deps.now().toISOString();
  const keep = await getTxn(deps.db, n.merged_into);
  const stmts = [
    ...n.moved.map((raw) => stmt(`UPDATE transaction_sources SET transaction_id=?, match_type='manual' WHERE raw_event_id=?`, t.id, raw)),
    stmt(`UPDATE transactions SET status='provisional', notes=NULL, updated_at=? WHERE id=?`, now, t.id),
    audit(deps, t.id, "unmerged", { from: n.merged_into }, "user", now),
  ];
  if (n.reference) {
    // Give the reference back only if the kept row got it from the merge.
    if (keep?.reference === n.reference) stmts.unshift(stmt(`UPDATE transactions SET reference=NULL WHERE id=?`, keep.id));
    stmts.push(stmt(`UPDATE transactions SET reference=? WHERE id=?`, n.reference, t.id));
  }
  await deps.db.batch(stmts);
  return true;
}

/** "Different payments" / "keep it": close the review without changing money. */
export async function keepReview(deps: Deps, reviewId: string): Promise<boolean> {
  const r = await getReview(deps.db, reviewId);
  if (!r || r.status !== "open") return false;
  const now = deps.now().toISOString();
  await deps.db.batch([
    stmt(`UPDATE review_items SET status='dismissed', resolved_at=? WHERE id=?`, now, reviewId),
    stmt(`UPDATE transactions SET status='provisional', updated_at=? WHERE id=? AND status='needs_review'`, now, r.transaction_id),
    // "It happened" on an alert missing from a statement is a user confirmation: stop re-flagging it.
    ...(r.reason === "not_in_statement" ? [stmt(`UPDATE transactions SET status='confirmed', updated_at=? WHERE id=? AND status='provisional'`, now, r.transaction_id)] : []),
    audit(deps, r.transaction_id, "review_kept", { reason: r.reason }, "user", now),
  ]);
  return true;
}

/** "This never happened" (e.g. an alert the statement doesn't contain): void it. */
export async function voidReview(deps: Deps, reviewId: string): Promise<boolean> {
  const r = await getReview(deps.db, reviewId);
  if (!r || r.status !== "open") return false;
  const t = await getTxn(deps.db, r.transaction_id);
  if (!t) return false;
  const now = deps.now().toISOString();
  await deps.db.batch([
    stmt(`UPDATE transactions SET status='void', reference=NULL, notes=?, updated_at=? WHERE id=?`, JSON.stringify({ voided: r.reason, reference: t.reference }), now, t.id),
    stmt(`UPDATE review_items SET status='resolved', resolved_at=? WHERE transaction_id=? AND status='open'`, now, t.id),
    audit(deps, t.id, "voided", { reason: r.reason }, "user", now),
  ]);
  return true;
}

export async function confirmSelfTransfer(deps: Deps, reviewId: string): Promise<boolean> {
  const r = await getReview(deps.db, reviewId);
  if (!r || r.status !== "open" || r.reason !== "possible_self_transfer" || !r.candidate_txn_id) return false;
  const now = deps.now().toISOString();
  await markPair(deps.db, r.transaction_id, r.candidate_txn_id, now, deps.newId, "user");
  await deps.db.run(`UPDATE review_items SET status='resolved', resolved_at=? WHERE id=?`, now, reviewId);
  return true;
}

/**
 * A message stored as 'parsed' but never linked to the ledger means a request died between the two steps.
 * Re-processing it is safe (idempotent) and stops a real payment from being lost behind the "already seen" check.
 */
export async function recoverOrphans(deps: Deps, limit = 2): Promise<number> {
  const rows = await deps.db.all<{ id: string; source: Source; source_event_id: string; sender: string | null; subject: string | null; body: string; received_at: string }>(
    `SELECT id, source, source_event_id, sender, subject, body, received_at FROM raw_events r
      WHERE status='parsed' AND source IN ('gmail','sms') AND body IS NOT NULL AND ingested_at < ?
        AND NOT EXISTS (SELECT 1 FROM transaction_sources s WHERE s.raw_event_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM investment_sources i WHERE i.raw_event_id = r.id) LIMIT ?`,
    new Date(deps.now().getTime() - 5 * 60_000).toISOString(), limit);
  let n = 0;
  for (const r of rows) {
    const raw = { source: r.source, sourceEventId: r.source_event_id, sender: r.sender, subject: r.subject, body: r.body, receivedAt: r.received_at, live: false };
    const parsed = parseRaw(raw);
    if (parsed.type === "txn" || parsed.type === "investment") { await processParsed(r.id, raw, parsed, deps); n++; }
  }
  return n;
}

/** Re-run current parsers over stored messages that previously failed to parse. Never sends live alerts. */
/**
 * Re-reads stored messages that no parser understood (after a parser update). Walks them oldest first;
 * `after` is the cursor from the previous call, so messages that still can't be read never block the rest.
 * `next` is null once the end is reached.
 */
export async function replayUnparsed(deps: Deps, limit = 3, after: string | null = null): Promise<{ examined: number; recovered: number; ignored: number; still: number; next: string | null }> {
  const [afterAt, afterId] = after ? [after.slice(0, after.lastIndexOf("|")), after.slice(after.lastIndexOf("|") + 1)] : ["", ""];
  const rows = await deps.db.all<{ id: string; source: Source; source_event_id: string; sender: string | null; subject: string | null; body: string; received_at: string }>(
    `SELECT id, source, source_event_id, sender, subject, body, received_at FROM raw_events
      WHERE status='unparsed' AND body IS NOT NULL AND source IN ('gmail','sms') AND (received_at > ? OR (received_at = ? AND id > ?))
      ORDER BY received_at, id LIMIT ?`, afterAt, afterAt, afterId, limit);
  const last = rows[rows.length - 1];
  const res = { examined: rows.length, recovered: 0, ignored: 0, still: 0, next: rows.length === limit && last ? `${last.received_at}|${last.id}` : null };
  for (const r of rows) {
    const raw = { source: r.source, sourceEventId: r.source_event_id, sender: r.sender, subject: r.subject, body: r.body, receivedAt: r.received_at, live: false };
    const parsed = parseRaw(raw);
    if (parsed.type === "unparsed") { res.still++; continue; }
    const redact = parsed.type === "ignored" && parsed.redact === true;
    await deps.db.run(`UPDATE raw_events SET status=?, parser=?, detail=?, body=CASE WHEN ? THEN NULL ELSE body END WHERE id=?`,
      parsed.type === "ignored" ? "ignored" : "parsed", parsed.parser, parsed.type === "ignored" ? parsed.reason : null, redact ? 1 : 0, r.id);
    if (parsed.type === "ignored") res.ignored++; else { await processParsed(r.id, raw, parsed, deps); res.recovered++; }
  }
  return res;
}
