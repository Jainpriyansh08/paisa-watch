import { sha256Hex } from "./auth";
import { counted, stmt } from "./db";
import { DATE_WINDOW, ingestParsed, processParsed, type Deps } from "./ingest";
import { assignOneToOne, type Candidate, type Incoming, type Match } from "./reconcile";
import { parseStatement, type ParsedStatement, type StatementRow } from "./statements/parse";
import { readTable } from "./statements/table";
import type { ParsedTxn, RawInput, Source } from "./types";

export interface AccountRef { id: string; institution: "SBI" | "IDFC FIRST"; accountKind: "credit_card" | "savings"; mask: string }

export function accountFromId(id: string): AccountRef | null {
  const m = /^(sbi|idfc)_(cc|sb)_(\d{4})$/.exec(id);
  if (!m) return null;
  return { id, institution: m[1] === "sbi" ? "SBI" : "IDFC FIRST", accountKind: m[2] === "cc" ? "credit_card" : "savings", mask: m[3]! };
}

/** Files named like this cover only some of an account's payments (set by the dashboard's Google Pay import). */
export const PARTIAL_STATEMENT = /\bGoogle Pay\b/i;

export interface CommitCounts { created: number; linked: number; review: number; skipped: number }

export interface ImportSummary {
  fileName: string | null;
  accountId: string;
  period: { start: string; end: string } | null;
  totalRows: number;
  alreadyImported: number;
  matched: number;               // confirm existing alert/SMS rows
  newRows: number;               // in statement, never seen live → missed alerts
  newDebitPaise: number;
  review: number;                // uncertain matches → review queue
  errors: Array<{ rowNo: number; reason: string }>;
  notInStatement: number;        // live rows in the period the statement doesn't contain
  committed?: CommitCounts;
  error?: string;                // set when the job was stopped as 'failed'
}

export type CreateResult =
  | { status: "error"; error: string }
  | { status: "needs_account"; jobId: string; choices: string[] }
  | { status: "preview"; jobId: string; summary: ImportSummary };

export type CommitResult =
  | { ok: true; done: true; summary: ImportSummary }
  /** remaining is null when another caller holds the job's lease (nothing was done; try again shortly). */
  | { ok: true; done: false; processed: number; remaining: number | null }
  | { ok: false; error: string };

interface PlannedRow { row: StatementRow; hash: string; match: Match | null; orphanRawId: string | null }
interface Plan { summary: ImportSummary; fresh: PlannedRow[]; account: AccountRef; notInStatementIds: string[] }

/** Worst-case D1 queries to apply one statement row (raw insert, ref lookup, batch statements, transfer pairing). */
const ROW_QUERY_COST = 12;
const PLAN_QUERY_COST = 6;

async function rowHashes(accountId: string, rows: StatementRow[]): Promise<string[]> {
  // Identical rows in one file (two ₹20 chai payments) get occurrence numbers, so they stay distinct,
  // while the same rows in an overlapping second upload hash identically and are skipped.
  const seen = new Map<string, number>();
  const out: string[] = [];
  for (const r of rows) {
    const base = [accountId, r.date, r.direction, r.amountPaise, r.description.toUpperCase().replace(/\s+/g, " "), r.reference ?? ""].join("|");
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    out.push(await sha256Hex(`${base}|#${n}`));
  }
  return out;
}

async function plan(deps: Deps, account: AccountRef, st: ParsedStatement, fileName: string | null, jobId: string | null): Promise<Plan> {
  const { db } = deps;
  const hashes = await rowHashes(account.id, st.rows);
  // Rows already stored. A stored row with no ledger link is an orphan (a run died mid-row): finish it, don't skip it.
  const stored = new Map<string, string | null>();
  for (let i = 0; i < hashes.length; i += 50) {
    const chunk = hashes.slice(i, i + 50);
    const found = await db.all<{ source_event_id: string; id: string; linked: number }>(
      `SELECT r.source_event_id, r.id, EXISTS (SELECT 1 FROM transaction_sources s WHERE s.raw_event_id = r.id) AS linked
         FROM raw_events r WHERE r.source='statement' AND r.source_event_id IN (${chunk.map(() => "?").join(",")})`, ...chunk);
    found.forEach((f) => stored.set(f.source_event_id, f.linked ? null : f.id));
  }
  const fresh = st.rows.map((row, i) => ({ row, hash: hashes[i]!, orphanRawId: stored.get(hashes[i]!) ?? null }))
    .filter((r) => !stored.has(r.hash) || r.orphanRawId !== null);

  const w = DATE_WINDOW.statement;
  const cands = st.period ? await db.all<{ id: string; direction: "debit" | "credit"; amount_paise: number; txn_date: string; merchant: string | null; reference: string | null; sources: string | null; status: string; this_job: number; pending_dup: number }>(
    `SELECT t.id, t.direction, t.amount_paise, t.txn_date, t.merchant, t.reference, t.status, GROUP_CONCAT(DISTINCT s.source) AS sources,
            MAX(CASE WHEN r.subject = ? THEN 1 ELSE 0 END) AS this_job,
            EXISTS (SELECT 1 FROM review_items ri WHERE ri.candidate_txn_id = t.id AND ri.status = 'open') AS pending_dup
       FROM transactions t LEFT JOIN transaction_sources s ON s.transaction_id = t.id LEFT JOIN raw_events r ON r.id = s.raw_event_id
      WHERE t.account_id = ? AND t.status != 'void' AND t.txn_date BETWEEN date(?, ?) AND date(?, ?)
      GROUP BY t.id ORDER BY t.txn_date, t.first_seen_at`,
    jobId ? `import:${jobId}` : "", account.id, st.period.start, `-${w} day`, st.period.end, `+${w} day`) : [];

  // Candidates backed by an *older* statement stay matchable (a re-export with different wording); one-to-one
  // assignment within this file still prevents merging two genuine purchases. Rows this job already linked are taken.
  const open = cands.filter((c) => !c.this_job);
  const candidates: Candidate[] = open.map((c) => ({
    id: c.id, accountId: account.id, direction: c.direction, amountPaise: c.amount_paise, txnDate: c.txn_date,
    merchant: c.merchant, reference: c.reference, sources: (c.sources ?? "").split(",").filter((s) => s && s !== "statement") as Source[] }));
  const incoming: Incoming[] = fresh.map(({ row }) => ({
    accountId: account.id, direction: row.direction, amountPaise: row.amountPaise, txnDate: row.date,
    merchant: row.counterparty, reference: row.reference, source: "statement" }));
  const { pairs } = assignOneToOne(incoming, candidates, w);
  const matchOf = new Map(pairs.map((p) => [p.incoming, { candidateId: p.candidateId, score: p.score, confidence: p.confidence } as Match]));
  const planned: PlannedRow[] = fresh.map((f, i) => ({ ...f, match: matchOf.get(i) ?? null }));

  // Anything paired (even uncertainly) or already awaiting a duplicate decision is not "missing" from the statement.
  const assigned = new Set(pairs.map((p) => p.candidateId));
  // A Google Pay statement lists only payments made through Google Pay, so card swipes, ATM withdrawals or
  // other apps' payments being absent from it says nothing: don't flag them.
  const partial = PARTIAL_STATEMENT.test(fileName ?? "");
  const notInStatementIds = st.period && !partial ? open.filter((c) =>
    c.status === "provisional" && !assigned.has(c.id) && !c.pending_dup && c.txn_date >= st.period!.start && c.txn_date <= st.period!.end
    && !(c.sources ?? "").split(",").includes("statement")).map((c) => c.id) : [];

  const high = planned.filter((p) => p.match?.confidence === "high");
  const newRows = planned.filter((p) => !p.match);
  return {
    account, fresh: planned, notInStatementIds,
    summary: {
      fileName, accountId: account.id, period: st.period, totalRows: st.rows.length,
      alreadyImported: st.rows.length - fresh.length, matched: high.length, newRows: newRows.length,
      newDebitPaise: newRows.filter((p) => p.row.direction === "debit").reduce((a, p) => a + p.row.amountPaise, 0),
      review: planned.filter((p) => p.match?.confidence === "medium").length,
      errors: st.errors.slice(0, 20).map((e) => ({ rowNo: e.rowNo, reason: e.reason })),
      notInStatement: notInStatementIds.length,
    },
  };
}

function toParsedTxn(account: AccountRef, r: StatementRow): ParsedTxn {
  const d = r.description;
  let hint: ParsedTxn["hint"];
  if (account.accountKind === "credit_card") {
    // Card credits: merchant refunds ("UPI/CR/…", "UPI/REF/…", fuel-surcharge waivers) vs paying the bill
    // ("IFT/…" transfers from your savings account, "UPI/<id>/<date>/" with no merchant, BBPS/NEFT payments).
    hint = r.direction === "debit" ? "purchase"
      : /refund|revers|\/(?:CR|REF|REV)\/|waiver|cashback|adjustment/i.test(d) ? "refund"
      : /payment|thank you|received|autopay|bbps|neft|imps|\bIFT\/|^UPI\/\d{12}\/\d{6}\/?$/i.test(d) ? "card_payment_received" : "refund";
  } else {
    hint = r.direction === "debit" ? "transfer_out" : /\bREV\b|revers|refund/i.test(d) ? "reversal" : "transfer_in";
  }
  return {
    accountKind: account.accountKind, institution: account.institution, accountMask: account.mask, direction: r.direction,
    amountPaise: r.amountPaise, txnDate: r.date, txnTime: null, counterparty: r.counterparty, reference: r.reference,
    hint, confidence: "high",
  };
}

function load(content: string): ParsedStatement | { error: string } {
  const t = readTable(new TextEncoder().encode(content));
  if (!t.ok) return { error: t.reason };
  return parseStatement(t.rows, t.text);
}

async function resolveAccount(deps: Deps, st: ParsedStatement): Promise<{ id: string } | { choices: string[] }> {
  const { institution, accountKind, mask } = st.detected;
  if (institution && accountKind && mask) {
    return { id: `${institution === "SBI" ? "sbi" : "idfc"}_${accountKind === "credit_card" ? "cc" : "sb"}_${mask}` };
  }
  const all = (await deps.db.all<{ id: string }>("SELECT id FROM accounts ORDER BY id")).map((a) => a.id);
  const fits = all.filter((id) => {
    const a = accountFromId(id);
    return a && (!institution || a.institution === institution) && (!accountKind || a.accountKind === accountKind) && (!mask || a.mask === mask);
  });
  return fits.length === 1 ? { id: fits[0]! } : { choices: fits.length ? fits : all };
}

/** Step 1: read the file and show what would happen. Writes only the job record. */
export async function createImport(deps: Deps, input: { bytes: Uint8Array; fileName: string | null; channel: "telegram" | "api"; accountId?: string }): Promise<CreateResult> {
  const t = readTable(input.bytes);
  if (!t.ok) return { status: "error", error: t.reason };
  const content = new TextDecoder().decode(input.bytes).replace(/^﻿/, "");
  const st = parseStatement(t.rows, t.text);
  if ("error" in st) return { status: "error", error: st.error };
  if (!st.rows.length) return { status: "error", error: `No transactions found${st.errors.length ? ` (${st.errors.length} unreadable rows)` : ""}.` };

  let accountId = input.accountId ?? null;
  let choices: string[] = [];
  if (accountId && !accountFromId(accountId)) return { status: "error", error: `Unknown account id ${accountId}` };
  if (!accountId) {
    const r = await resolveAccount(deps, st);
    if ("id" in r) accountId = r.id; else choices = r.choices;
  }
  const jobId = deps.newId();
  await deps.db.run(
    `INSERT INTO import_jobs (id, file_name, file_sha256, content, account_id, status, channel, created_at) VALUES (?,?,?,?,?,?,?,?)`,
    jobId, input.fileName, await sha256Hex(content), content, accountId, accountId ? "preview" : "needs_account", input.channel, deps.now().toISOString());
  if (!accountId) return { status: "needs_account", jobId, choices };
  return previewJob(deps, jobId);
}

export async function setImportAccount(deps: Deps, jobId: string, accountId: string): Promise<CreateResult> {
  if (!accountFromId(accountId)) return { status: "error", error: `Unknown account id ${accountId}` };
  const ch = await deps.db.run("UPDATE import_jobs SET account_id = ?, status = 'preview' WHERE id = ? AND status IN ('needs_account','preview')", accountId, jobId);
  if (!ch.changes) return { status: "error", error: "This import is no longer open." };
  return previewJob(deps, jobId);
}

interface JobRow { content: string | null; account_id: string | null; status: string; file_name: string | null; created_at: string; progress: string | null }

async function openJob(deps: Deps, jobId: string, statuses: string[]) {
  const job = await deps.db.first<JobRow>("SELECT content, account_id, status, file_name, created_at, progress FROM import_jobs WHERE id = ?", jobId);
  if (!job || !statuses.includes(job.status) || !job.content || !job.account_id) return { error: "This import is no longer open." } as const;
  if (job.status === "preview" && deps.now().getTime() - Date.parse(job.created_at) > 24 * 3600_000) return { error: "This preview expired (24 h). Send the file again." } as const;
  const st = load(job.content);
  if ("error" in st) return { error: st.error } as const;
  return { job, st, account: accountFromId(job.account_id)! } as const;
}

export async function previewJob(deps: Deps, jobId: string): Promise<CreateResult> {
  const o = await openJob(deps, jobId, ["preview"]);
  if ("error" in o) return { status: "error", error: o.error! };
  const p = await plan(deps, o.account, o.st, o.job.file_name, jobId);
  await deps.db.run("UPDATE import_jobs SET summary = ? WHERE id = ?", JSON.stringify(p.summary), jobId);
  return { status: "preview", jobId, summary: p.summary };
}

/** A chunk holds the job for this long; a caller that finds it held does nothing (a crashed chunk's lease simply expires). */
export const LEASE_MS = 60_000;
/** Chunks that may throw before the job is stopped as 'failed'. */
export const MAX_IMPORT_FAILURES = 3;

/** Thrown by commitJob when this failure stopped the job for good (status 'failed'). `cause` is the original error. */
export class ImportFailedError extends Error {
  constructor(readonly jobId: string, cause: unknown) {
    super(`Import ${jobId} failed: ${errorText(cause)}`, { cause });
    this.name = "ImportFailedError";
  }
}

const errorText = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 500);

/**
 * Step 2: apply, in chunks that fit the per-invocation query budget. The first call claims the job
 * (a double tap can't apply it twice); later calls — the minute cron or another API call — continue it.
 * Each chunk re-plans from the database, so progress survives crashes and nothing is applied twice.
 * A chunk takes a short lease, so concurrent callers don't run the same job at once (they get
 * `remaining: null` and should simply try again later). A job whose chunk throws MAX_IMPORT_FAILURES
 * times in a row is stopped: status 'failed', content cleared; rows already applied stay.
 */
export async function commitJob(deps: Deps, jobId: string, queryBudget = 45): Promise<CommitResult> {
  const c = counted(deps.db);
  const d: Deps = { ...deps, db: c.db, cache: { accounts: new Set() } };
  const now = d.now();
  const claim = await d.db.run("UPDATE import_jobs SET status = 'committing' WHERE id = ? AND status = 'preview'", jobId);
  // The lease query (and the status check on a miss) go through the counted db, so the row loop below accounts for them.
  const lease = await d.db.run(
    "UPDATE import_jobs SET lease_until = ? WHERE id = ? AND status = 'committing' AND (lease_until IS NULL OR lease_until < ?)",
    new Date(now.getTime() + LEASE_MS).toISOString(), jobId, now.toISOString());
  if (!lease.changes) {
    const j = await d.db.first<{ status: string }>("SELECT status FROM import_jobs WHERE id = ?", jobId);
    if (j?.status === "committing") return { ok: true, done: false, processed: 0, remaining: null }; // another caller is on it
    return { ok: false, error: j?.status === "failed" ? "This import failed and was stopped." : "Already committed or no longer open." };
  }

  let counts: CommitCounts = { created: 0, linked: 0, review: 0, skipped: 0 };
  let processed = 0;
  let p: Plan;
  try {
    const o = await openJob(d, jobId, ["committing"]);
    if ("error" in o) {
      await d.db.run("UPDATE import_jobs SET lease_until = NULL WHERE id = ?", jobId);
      return { ok: false, error: claim.changes ? o.error! : "Already committed or no longer open." };
    }
    p = await plan(d, o.account, o.st, o.job.file_name, jobId);
    if (o.job.progress) counts = JSON.parse(o.job.progress);
    for (const f of p.fresh) {
      if (c.used() + ROW_QUERY_COST + PLAN_QUERY_COST > queryBudget) break;
      const raw: RawInput = { source: "statement", sourceEventId: f.hash, subject: `import:${jobId}`, sender: o.job.file_name,
        body: JSON.stringify(f.row.cells), receivedAt: d.now().toISOString(), live: false };
      const parsed = { type: "txn" as const, parser: "statement_v1", txn: toParsedTxn(p.account, f.row) };
      const opts = { forcedMatch: f.match, confirm: true };
      const out = f.orphanRawId ? await processParsed(f.orphanRawId, raw, parsed, d, opts) : await ingestParsed(raw, parsed, d, opts);
      if (out.status === "created") counts.created++;
      else if (out.status === "linked") counts.linked++;
      else if (out.status === "needs_review") counts.review++;
      else counts.skipped++;
      processed++;
    }
  } catch (e) {
    // Rows already applied are idempotent; the next run resumes from where this stopped. One query, inside PLAN_QUERY_COST.
    const r = await d.db.first<{ status: string }>(
      `UPDATE import_jobs SET progress = ?, lease_until = NULL, failures = failures + 1,
              status  = CASE WHEN failures + 1 >= ? THEN 'failed' ELSE status END,
              content = CASE WHEN failures + 1 >= ? THEN NULL ELSE content END,
              summary = CASE WHEN failures + 1 >= ? THEN json_set(COALESCE(summary, '{}'), '$.error', ?, '$.committed', json(?)) ELSE summary END
        WHERE id = ? AND status = 'committing' RETURNING status`,
      JSON.stringify(counts), MAX_IMPORT_FAILURES, MAX_IMPORT_FAILURES, MAX_IMPORT_FAILURES, errorText(e), JSON.stringify(counts), jobId,
    ).catch(() => null); // the database itself may be what failed; the lease then just expires
    if (r?.status === "failed") throw new ImportFailedError(jobId, e);
    throw e;
  }
  const remaining = p.fresh.length - processed;
  if (remaining > 0) {
    // A chunk that made progress clears the failure count: only consecutive failures stop a job.
    await d.db.run(`UPDATE import_jobs SET progress = ?, lease_until = NULL${processed ? ", failures = 0" : ""} WHERE id = ?`, JSON.stringify(counts), jobId);
    return { ok: true, done: false, processed, remaining };
  }

  // Final chunk: alerts in the statement period that the statement doesn't contain go to review.
  const nowIso = d.now().toISOString();
  const flags = p.notInStatementIds.map((id) => stmt(
    `INSERT INTO review_items (id, transaction_id, reason, created_at)
     SELECT ?, ?, 'not_in_statement', ? WHERE NOT EXISTS (SELECT 1 FROM review_items WHERE transaction_id = ? AND reason = 'not_in_statement')`,
    d.newId(), id, nowIso, id));
  const preview = await d.db.first<{ summary: string | null }>("SELECT summary FROM import_jobs WHERE id = ?", jobId);
  const summary: ImportSummary = { ...(preview?.summary ? JSON.parse(preview.summary) : p.summary), committed: counts };
  await deps.db.batch([
    ...flags,
    stmt("UPDATE import_jobs SET status = 'committed', committed_at = ?, content = NULL, progress = NULL, lease_until = NULL, summary = ? WHERE id = ?", nowIso, JSON.stringify(summary), jobId),
    stmt(`INSERT INTO audit_log (id, entity, entity_id, action, detail, actor, at) VALUES (?,?,?,?,?,?,?)`,
      d.newId(), "import_job", jobId, "committed", JSON.stringify(counts), "user", nowIso),
  ]);
  return { ok: true, done: true, summary };
}

export async function cancelJob(deps: Deps, jobId: string): Promise<boolean> {
  const r = await deps.db.run("UPDATE import_jobs SET status = 'cancelled', content = NULL WHERE id = ? AND status IN ('needs_account','preview')", jobId);
  return r.changes > 0;
}

/** Jobs a cron run should continue: not leased by another caller, healthiest first, then oldest. */
export async function committingJobs(deps: Deps): Promise<Array<{ id: string; channel: string }>> {
  return deps.db.all(
    "SELECT id, channel FROM import_jobs WHERE status = 'committing' AND (lease_until IS NULL OR lease_until < ?) ORDER BY failures, created_at LIMIT 1",
    deps.now().toISOString());
}
