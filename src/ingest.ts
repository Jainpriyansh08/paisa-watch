import { classifyKind } from "./classify";
import { categorise, loadUserRules } from "./categorise";
import type { Config } from "./config";
import { isUniqueViolation, stmt, type Db } from "./db";
import { parseRaw } from "./parsers";
import { scoreMatch, type Candidate } from "./reconcile";
import { diffDays, istDate } from "./time";
import type { ParsedTxn, RawInput, Source } from "./types";

export interface Deps { db: Db; cfg: Config; now: () => Date; newId: () => string }

export type Outcome =
  | { status: "duplicate_event" }
  | { status: "ignored" | "unparsed"; rawEventId: string; detail: string }
  | { status: "linked"; rawEventId: string; transactionId: string; matchType: "reference" | "fuzzy" }
  | { status: "created" | "needs_review"; rawEventId: string; transactionId: string; live: boolean };

const DATE_WINDOW: Record<Source, number> = { gmail: 1, sms: 1, statement: 3, manual: 1 };

export function accountIdFor(p: ParsedTxn): string {
  const inst = p.institution === "SBI" ? "sbi" : "idfc";
  return `${inst}_${p.accountKind === "credit_card" ? "cc" : "sb"}_${p.accountMask}`;
}

function cleanMerchant(s: string | null): string | null {
  if (!s) return null;
  return s.replace(/\s+/g, " ").replace(/[.\s]+$/, "").trim() || null;
}

/**
 * Raw input → canonical ledger. Idempotent: the same raw event never produces a second row,
 * and the same real transaction seen through a second source links to the existing row.
 */
export async function ingest(raw: RawInput, deps: Deps): Promise<Outcome> {
  const { db, cfg } = deps;
  const nowIso = deps.now().toISOString();
  const parsed = parseRaw(raw);
  const rawEventId = deps.newId();
  const status = parsed.type === "txn" ? "parsed" : parsed.type;
  const redact = parsed.type === "ignored" && parsed.redact === true;
  const ins = await db.run(
    `INSERT INTO raw_events (id, source, source_event_id, sender, subject, body, received_at, ingested_at, live, status, parser, detail)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source, source_event_id) DO NOTHING`,
    rawEventId, raw.source, raw.sourceEventId, raw.sender ?? null, raw.subject ?? null, redact ? null : raw.body,
    raw.receivedAt, nowIso, raw.live ? 1 : 0, status, parsed.parser, parsed.type === "txn" ? null : parsed.reason);
  if (ins.changes === 0) return { status: "duplicate_event" };
  if (parsed.type !== "txn") return { status: parsed.type, rawEventId, detail: parsed.reason };

  const p = parsed.txn;
  const accountId = accountIdFor(p);
  await db.run(
    `INSERT INTO accounts (id, kind, institution, mask, is_liability, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
    accountId, p.accountKind, p.institution, p.accountMask, p.accountKind === "credit_card" ? 1 : 0, nowIso);

  const merchant = cleanMerchant(p.counterparty);
  let kind = classifyKind(p, raw.body, cfg);
  const cat = categorise(merchant, kind, cfg, await loadUserRules(db));
  if (cat.kind) kind = cat.kind;

  const link = async (txnId: string, matchType: "reference" | "fuzzy", confidence: string): Promise<Outcome> => {
    await db.batch([
      stmt(`INSERT INTO transaction_sources (raw_event_id, transaction_id, source, match_type, confidence, created_at) VALUES (?,?,?,?,?,?)`,
        rawEventId, txnId, raw.source, matchType, confidence, nowIso),
      // Fill facts the earlier source lacked (e.g. time or reference); never overwrite known values.
      stmt(`UPDATE transactions SET txn_time = COALESCE(txn_time, ?), reference = COALESCE(reference, ?), updated_at = ? WHERE id = ?`,
        p.txnTime, p.reference, nowIso, txnId),
      stmt(`INSERT INTO audit_log (id, entity, entity_id, action, detail, actor, at) VALUES (?,?,?,?,?,?,?)`,
        deps.newId(), "transaction", txnId, "linked_source", JSON.stringify({ rawEventId, source: raw.source, matchType }), "system", nowIso),
    ]);
    return { status: "linked", rawEventId, transactionId: txnId, matchType };
  };

  const byRef = async () => p.reference
    ? db.first<{ id: string }>("SELECT id FROM transactions WHERE account_id = ? AND reference = ?", accountId, p.reference)
    : null;

  const existing = await byRef();
  if (existing) return link(existing.id, "reference", "high");

  // Cross-source fuzzy match (e.g. alert + statement row for the same purchase).
  const window = DATE_WINDOW[raw.source];
  const rows = await db.all<{ id: string; txn_date: string; merchant: string | null; reference: string | null; sources: string | null }>(
    `SELECT t.id, t.txn_date, t.merchant, t.reference, GROUP_CONCAT(DISTINCT s.source) AS sources
       FROM transactions t LEFT JOIN transaction_sources s ON s.transaction_id = t.id
      WHERE t.account_id = ? AND t.direction = ? AND t.amount_paise = ? AND t.status != 'void'
        AND t.txn_date BETWEEN date(?, ?) AND date(?, ?)
      GROUP BY t.id ORDER BY t.txn_date, t.first_seen_at`,
    accountId, p.direction, p.amountPaise, p.txnDate, `-${window} day`, p.txnDate, `+${window} day`);
  const incoming = { accountId, direction: p.direction, amountPaise: p.amountPaise, txnDate: p.txnDate, merchant, reference: p.reference, source: raw.source };
  const scored = rows
    .map((r) => scoreMatch(incoming, {
      id: r.id, accountId, direction: p.direction, amountPaise: p.amountPaise, txnDate: r.txn_date, merchant: r.merchant,
      reference: r.reference, sources: (r.sources ?? "").split(",").filter(Boolean) as Source[] } satisfies Candidate, window))
    .filter((m) => m !== null)
    .sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (best?.confidence === "high") return link(best.candidateId, "fuzzy", "high");

  const txnId = deps.newId();
  const needsReview = best?.confidence === "medium";
  const txnStatus = needsReview ? "needs_review" : "provisional";
  const stmts = [
    stmt(`INSERT INTO transactions (id, account_id, direction, amount_paise, txn_date, txn_time, kind, merchant_raw, merchant, reference,
            bucket, category, category_source, status, confidence, first_seen_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      txnId, accountId, p.direction, p.amountPaise, p.txnDate, p.txnTime, kind, p.counterparty, merchant, p.reference,
      cat.bucket, cat.category, cat.source, txnStatus, p.confidence, nowIso, nowIso),
    stmt(`INSERT INTO transaction_sources (raw_event_id, transaction_id, source, match_type, confidence, created_at) VALUES (?,?,?,?,?,?)`,
      rawEventId, txnId, raw.source, "created", "high", nowIso),
    stmt(`INSERT INTO audit_log (id, entity, entity_id, action, detail, actor, at) VALUES (?,?,?,?,?,?,?)`,
      deps.newId(), "transaction", txnId, "created", JSON.stringify({ rawEventId, source: raw.source, kind }), "system", nowIso),
  ];
  if (needsReview) {
    stmts.push(stmt(`INSERT INTO review_items (id, transaction_id, reason, candidate_txn_id, created_at) VALUES (?,?,?,?,?)`,
      deps.newId(), txnId, "possible_duplicate", best!.candidateId, nowIso));
  }
  if (cat.bucket === "uncategorised") {
    stmts.push(stmt(`INSERT INTO review_items (id, transaction_id, reason, created_at) VALUES (?,?,?,?)`,
      deps.newId(), txnId, "uncategorised", nowIso));
  }
  try {
    await db.batch(stmts);
  } catch (e) {
    // Another source inserted the same referenced transaction concurrently: link instead.
    if (isUniqueViolation(e)) {
      const again = await byRef();
      if (again) return link(again.id, "reference", "high");
    }
    throw e;
  }
  const live = raw.live && diffDays(istDate(new Date(raw.receivedAt)), p.txnDate) <= cfg.liveWindowDays;
  return { status: needsReview ? "needs_review" : "created", rawEventId, transactionId: txnId, live };
}
