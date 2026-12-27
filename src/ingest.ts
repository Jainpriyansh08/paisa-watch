import { classifyKind } from "./classify";
import { categorise, loadUserRules, type Rule } from "./categorise";
import type { Config } from "./config";
import { isUniqueViolation, stmt, type Db, type Stmt } from "./db";
import { parseRaw } from "./parsers";
import { scoreMatch, type Candidate, type Match } from "./reconcile";
import { pairTransfers } from "./transfers";
import { diffDays, istDate } from "./time";
import { recordInvestment } from "./investments";
import type { ParseResult, ParsedTxn, RawInput, Source } from "./types";

export interface Deps {
  db: Db; cfg: Config; now: () => Date; newId: () => string;
  /** Per-request memo so bulk work (statements) doesn't reload rules/accounts for every row. */
  cache?: { rules?: Rule[]; accounts?: Set<string> };
}

export type Outcome =
  | { status: "duplicate_event" }
  | { status: "ignored" | "unparsed"; rawEventId: string; detail: string }
  | { status: "linked"; rawEventId: string; transactionId: string; matchType: "reference" | "fuzzy" }
  | { status: "created" | "needs_review"; rawEventId: string; transactionId: string; live: boolean }
  | { status: "investment"; rawEventId: string; investmentId: string; merged: boolean };

export interface ProcessOptions {
  /**
   * Batch reconciliation (statements) decides matches globally with one-to-one assignment.
   * `undefined` = search per row; `null` = assignment found no match; otherwise use this match.
   */
  forcedMatch?: Match | null;
  /** Statement rows are authoritative: created/linked rows become 'confirmed'. */
  confirm?: boolean;
}

export const DATE_WINDOW: Record<Source, number> = { gmail: 1, sms: 1, statement: 3, manual: 1 };

export function accountIdFor(p: Pick<ParsedTxn, "institution" | "accountKind" | "accountMask">): string {
  const inst = p.institution === "SBI" ? "sbi" : "idfc";
  return `${inst}_${p.accountKind === "credit_card" ? "cc" : "sb"}_${p.accountMask}`;
}

export function cleanMerchant(s: string | null): string | null {
  if (!s) return null;
  return s.replace(/\s+/g, " ").replace(/[.\s]+$/, "").trim() || null;
}

/** Layer-1 idempotency: returns the new raw event id, or null if this exact input was seen before. */
export async function insertRaw(raw: RawInput, parsed: ParseResult, deps: Deps): Promise<string | null> {
  const rawEventId = deps.newId();
  const status = parsed.type === "txn" || parsed.type === "investment" ? "parsed" : parsed.type;
  const redact = parsed.type === "ignored" && parsed.redact === true;
  const ins = await deps.db.run(
    `INSERT INTO raw_events (id, source, source_event_id, sender, subject, body, received_at, ingested_at, live, status, parser, detail)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source, source_event_id) DO NOTHING`,
    rawEventId, raw.source, raw.sourceEventId, raw.sender ?? null, raw.subject ?? null, redact ? null : raw.body,
    raw.receivedAt, deps.now().toISOString(), raw.live ? 1 : 0, status, parsed.parser, "reason" in parsed ? parsed.reason : null);
  return ins.changes === 0 ? null : rawEventId;
}

/** Raw input → canonical ledger. Idempotent and safe to retry. */
export async function ingest(raw: RawInput, deps: Deps, opts: ProcessOptions = {}): Promise<Outcome> {
  return ingestParsed(raw, parseRaw(raw), deps, opts);
}

export async function ingestParsed(raw: RawInput, parsed: ParseResult, deps: Deps, opts: ProcessOptions = {}): Promise<Outcome> {
  const rawEventId = await insertRaw(raw, parsed, deps);
  if (!rawEventId) return { status: "duplicate_event" };
  return processParsed(rawEventId, raw, parsed, deps, opts);
}

/** Turns an already-stored raw event into ledger rows. Also used by parser replay. */
export async function processParsed(rawEventId: string, raw: RawInput, parsed: ParseResult, deps: Deps, opts: ProcessOptions = {}): Promise<Outcome> {
  const { db, cfg } = deps;
  const nowIso = deps.now().toISOString();
  if (parsed.type === "investment") {
    const r = await recordInvestment(deps, rawEventId, parsed.inv);
    return { status: "investment", rawEventId, investmentId: r.id, merged: r.merged };
  }
  if (parsed.type !== "txn") return { status: parsed.type, rawEventId, detail: parsed.reason };

  const p = parsed.txn;
  const accountId = accountIdFor(p);
  if (!deps.cache?.accounts?.has(accountId)) {
    await db.run(
      `INSERT INTO accounts (id, kind, institution, mask, is_liability, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
      accountId, p.accountKind, p.institution, p.accountMask, p.accountKind === "credit_card" ? 1 : 0, nowIso);
    deps.cache?.accounts?.add(accountId);
  }

  const merchant = cleanMerchant(p.counterparty);
  let kind = classifyKind(p, raw.body, cfg);
  const rules = deps.cache?.rules ?? await loadUserRules(db);
  if (deps.cache && !deps.cache.rules) deps.cache.rules = rules;
  let cat = categorise(merchant, kind, cfg, rules);
  if (cat.kind) kind = cat.kind;
  // A large credit into savings is almost certainly salary even before the employer name is configured.
  // …unless the same amount just left another of your own accounts: then it's a transfer, not salary.
  if (kind === "income" && cat.category !== "Salary" && cat.source !== "user_rule" && p.accountKind === "savings"
      && p.amountPaise >= Math.round(cfg.expectedSalaryPaise * 0.8)
      && !(await db.first(`SELECT 1 AS x FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.kind = 'savings' AND t.account_id != ?
            AND t.direction = 'debit' AND t.amount_paise = ? AND t.status != 'void' AND t.txn_date BETWEEN date(?, '-1 day') AND date(?, '+1 day') LIMIT 1`,
            accountId, p.amountPaise, p.txnDate, p.txnDate))) {
    cat = { bucket: "income", category: "Salary", source: "salary_heuristic" };
  }

  const audit = (txnId: string, action: string, detail: unknown): Stmt =>
    stmt(`INSERT INTO audit_log (id, entity, entity_id, action, detail, actor, at) VALUES (?,?,?,?,?,?,?)`,
      deps.newId(), "transaction", txnId, action, JSON.stringify(detail), "system", nowIso);

  const link = async (txnId: string, matchType: "reference" | "fuzzy", confidence: string): Promise<Outcome> => {
    const stmts = [
      stmt(`INSERT INTO transaction_sources (raw_event_id, transaction_id, source, match_type, confidence, created_at) VALUES (?,?,?,?,?,?)`,
        rawEventId, txnId, raw.source, matchType, confidence, nowIso),
      // Fill facts the earlier source lacked (time, reference); never overwrite known values.
      stmt(`UPDATE transactions SET txn_time = COALESCE(txn_time, ?), reference = COALESCE(reference, ?), updated_at = ? WHERE id = ?`,
        p.txnTime, p.reference, nowIso, txnId),
      audit(txnId, "linked_source", { rawEventId, source: raw.source, matchType }),
    ];
    if (opts.confirm) stmts.push(stmt(`UPDATE transactions SET status = 'confirmed' WHERE id = ? AND status = 'provisional'`, txnId));
    await db.batch(stmts);
    return { status: "linked", rawEventId, transactionId: txnId, matchType };
  };

  const byRef = async () => p.reference
    ? db.first<{ id: string }>("SELECT id FROM transactions WHERE account_id = ? AND reference = ? AND status != 'void'", accountId, p.reference)
    : null;

  const existing = await byRef();
  if (existing) return link(existing.id, "reference", "high");

  let best: Match | null | undefined = opts.forcedMatch;
  if (best === undefined) {
    // Per-event cross-source fuzzy match (e.g. an alert arriving after a statement row for the same purchase).
    const window = DATE_WINDOW[raw.source];
    const rows = await db.all<{ id: string; txn_date: string; merchant: string | null; reference: string | null; sources: string | null }>(
      `SELECT t.id, t.txn_date, t.merchant, t.reference, GROUP_CONCAT(DISTINCT s.source) AS sources
         FROM transactions t LEFT JOIN transaction_sources s ON s.transaction_id = t.id
        WHERE t.account_id = ? AND t.direction = ? AND t.amount_paise = ? AND t.status != 'void'
          AND t.txn_date BETWEEN date(?, ?) AND date(?, ?)
        GROUP BY t.id ORDER BY t.txn_date, t.first_seen_at`,
      accountId, p.direction, p.amountPaise, p.txnDate, `-${window} day`, p.txnDate, `+${window} day`);
    const incoming = { accountId, direction: p.direction, amountPaise: p.amountPaise, txnDate: p.txnDate, merchant, reference: p.reference, source: raw.source };
    best = rows
      .map((r) => scoreMatch(incoming, {
        id: r.id, accountId, direction: p.direction, amountPaise: p.amountPaise, txnDate: r.txn_date, merchant: r.merchant,
        reference: r.reference, sources: (r.sources ?? "").split(",").filter(Boolean) as Source[] } satisfies Candidate, window))
      .filter((m) => m !== null)
      .sort((a, b) => b.score - a.score)[0] ?? null;
  }
  if (best?.confidence === "high") return link(best.candidateId, "fuzzy", "high");

  const txnId = deps.newId();
  const needsReview = best?.confidence === "medium";
  const txnStatus = needsReview ? "needs_review" : opts.confirm ? "confirmed" : "provisional";
  const stmts = [
    stmt(`INSERT INTO transactions (id, account_id, direction, amount_paise, txn_date, txn_time, kind, merchant_raw, merchant, reference,
            bucket, category, category_source, status, confidence, first_seen_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      txnId, accountId, p.direction, p.amountPaise, p.txnDate, p.txnTime, kind, p.counterparty, merchant, p.reference,
      cat.bucket, cat.category, cat.source, txnStatus, p.confidence, nowIso, nowIso),
    stmt(`INSERT INTO transaction_sources (raw_event_id, transaction_id, source, match_type, confidence, created_at) VALUES (?,?,?,?,?,?)`,
      rawEventId, txnId, raw.source, "created", "high", nowIso),
    audit(txnId, "created", { rawEventId, source: raw.source, kind }),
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
  await pairTransfers(db, cfg, txnId, deps);
  const live = raw.live && diffDays(istDate(new Date(raw.receivedAt)), p.txnDate) <= cfg.liveWindowDays;
  return { status: needsReview ? "needs_review" : "created", rawEventId, transactionId: txnId, live };
}
