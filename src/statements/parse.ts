import { parseRupeesToPaise } from "../money";
import { parseBankDate } from "../time";
import type { Direction } from "../types";

export interface StatementRow {
  rowNo: number;              // 1-based line in the file, for error messages
  date: string;
  description: string;
  reference: string | null;
  counterparty: string | null;
  direction: Direction;
  amountPaise: number;
  cells: string[];
}
export interface RowError { rowNo: number; reason: string; cells: string[] }

export interface ParsedStatement {
  rows: StatementRow[];
  errors: RowError[];
  header: string[];
  detected: { institution: "SBI" | "IDFC FIRST" | null; accountKind: "credit_card" | "savings" | null; mask: string | null };
  period: { start: string; end: string } | null;
}

type Role = "date" | "description" | "reference" | "debit" | "credit" | "amount" | "drcr";

/** Header text → column role. Order matters: first match wins per column. */
const ROLE_PATTERNS: Array<[Role, RegExp]> = [
  ["date", /^(txn\.?|tran\.?|transaction|posting)?\s*date$|^date$|transaction date|txn date|tran date/i],
  ["drcr", /^(dr\s*\/\s*cr|cr\s*\/\s*dr|type|debit\s*\/\s*credit)$/i],
  ["debit", /debit|withdrawal|^dr\.?$|paid out/i],
  ["credit", /credit|deposit|^cr\.?$|paid in/i],
  ["amount", /amount|^amt/i],
  ["reference", /ref|chq|cheque|utr/i],
  ["description", /description|narration|particulars|details|remarks|merchant/i],
];

interface Mapping { headerRow: number; cols: Partial<Record<Role, number>> }

function mapHeader(cells: string[]): Partial<Record<Role, number>> {
  const cols: Partial<Record<Role, number>> = {};
  cells.forEach((raw, i) => {
    const h = raw.replace(/\(.*?\)|₹|inr|rs\.?/gi, "").replace(/\s+/g, " ").trim();
    if (!h) return;
    if (/value date|balance/i.test(h)) return; // posting/value dates and balances are not the transaction
    for (const [role, re] of ROLE_PATTERNS) {
      if (re.test(h) && cols[role] === undefined) { cols[role] = i; return; }
    }
  });
  return cols;
}

function findHeader(rows: string[][]): Mapping | null {
  for (let i = 0; i < Math.min(rows.length, 60); i++) {
    const cols = mapHeader(rows[i]!);
    const hasAmount = (cols.debit !== undefined && cols.credit !== undefined) || cols.amount !== undefined;
    if (cols.date !== undefined && hasAmount && cols.description !== undefined) return { headerRow: i, cols };
  }
  return null;
}

const EMPTY = /^(-|–|0|0\.00|nil|)$/i;

function amountCell(s: string | undefined): number | null {
  const v = (s ?? "").replace(/(?:dr|cr)\.?$/i, "").trim();
  if (EMPTY.test(v)) return null;
  return parseRupeesToPaise(v.replace(/^-/, ""));
}

/** UPI RRN (12 digits) or NEFT/IMPS references embedded in narrations like "UPI/DR/512345678901/NAME/…". */
export function extractReference(desc: string, refCell?: string): string | null {
  // A reversal or adjustment repeats the original payment's UPI id: it is its own (opposite) row, not the same one.
  if (/\/(?:REV|CREDIT ADJUSTMENT)\/|\bREVERSAL\b/i.test(desc)) return null;
  // SIP / mandate / standing-instruction debits print the mandate number, which repeats every month.
  if (/\b(?:SIP|NACH|ACH|ECS|MANDATE|SI)\b/i.test(desc) && !/(?:UPI|IMPS)[\/-]/i.test(desc)) return null;
  const upi = /(?:UPI|IMPS)[\/-](?:[A-Z0-9]{2,4}[\/-])?(\d{12})\b/i.exec(desc) ?? /(?:^|\D)(\d{12})(?:\D|$)/.exec(desc);
  if (upi) return upi[1]!;
  const neft = /NEFT[\s\/:-]*(?:CR|DR)?[\s\/:-]*([A-Z]{4}[A-Z0-9]{6,18})/i.exec(desc);
  if (neft) return neft[1]!.toUpperCase();
  const r = (refCell ?? "").trim();
  if (/^\d{12}$/.test(r) || /^[A-Z]{4}[A-Z0-9]{8,18}$/i.test(r)) return r.toUpperCase();
  return null;
}

/** Payee name from common narrations; falls back to the narration itself. */
export function extractCounterparty(desc: string): string | null {
  const d = desc.replace(/\s+/g, " ").trim();
  const upi = /UPI[\/-](?:DR|CR|P2A|P2M)?[\/-]?\d{12}[\/-]([^\/]+?)[\/-]/i.exec(d);
  if (upi) return upi[1]!.trim();
  const neft = /(?:NEFT|IMPS|RTGS)[^\/]*?\/(?:[A-Z0-9]+)\/([^\/]+?)(?:\/|$)/i.exec(d);
  if (neft && /[A-Z]{3}/i.test(neft[1]!)) return neft[1]!.trim();
  return d.slice(0, 80) || null;
}

function detectAccount(text: string): ParsedStatement["detected"] {
  const head = text.slice(0, 6000);
  const institution = /state bank of india|\bSBI\b/i.test(head) ? "SBI" : /IDFC/i.test(head) ? "IDFC FIRST" : null;
  const accountKind = /credit card|card no|card number|card ending/i.test(head) ? "credit_card" : /savings|account no|a\/c no|account number/i.test(head) ? "savings" : null;
  const m = /(?:account|a\/c|card)\s*(?:no\.?|number|ending)\s*[:#,\-\s"]*[X*x_\d\s-]*?(\d{4})(?!\d)/i.exec(head);
  return { institution, accountKind, mask: m?.[1] ?? null };
}

const DATE_TOKEN = String.raw`(\d{1,2}[\s\-/.][A-Za-z]{3,9}[\s\-/.,]*\d{2,4}|\d{1,2}[\-/.]\d{1,2}[\-/.]\d{2,4}|\d{4}-\d{2}-\d{2})`;
/** "Statement Period: 01/11/2026 to 30/11/2026" — the period the bank says the file covers (wider than the rows). */
function statedPeriod(text: string, rows: { start: string; end: string } | null): { start: string; end: string } | null {
  const m = new RegExp(String.raw`(?:statement period|period|from)\s*[:,"]*\s*${DATE_TOKEN}\s*(?:to|-|–|till)\s*${DATE_TOKEN}`, "i").exec(text.slice(0, 6000));
  if (!m) return null;
  try {
    const start = parseBankDate(m[1]!.replace(/[,]/g, " ").replace(/\s+/g, " ").trim()), end = parseBankDate(m[2]!.replace(/[,]/g, " ").replace(/\s+/g, " ").trim());
    if (start > end) return null;
    // Never narrower than the rows themselves.
    return rows ? { start: start < rows.start ? start : rows.start, end: end > rows.end ? end : rows.end } : { start, end };
  } catch { return null; }
}

export function parseStatement(rows: string[][], text: string): ParsedStatement | { error: string } {
  const map = findHeader(rows);
  if (!map) return { error: "Couldn't find the transaction table (looked for Date, Description and Debit/Credit or Amount columns)." };
  const { cols, headerRow } = map;
  const out: StatementRow[] = [], errors: RowError[] = [];
  // For a single Amount column, decide once per statement how direction is expressed:
  // explicit Dr/Cr (column or suffix) > minus sign for debits (bank exports) > card statements (unmarked = debit).
  const body = rows.slice(headerRow + 1);
  const amountMode: "flags" | "signed" | "card" | "unknown" =
    cols.amount === undefined ? "unknown"
    : cols.drcr !== undefined || body.some((r) => /\b(cr|dr)\.?$/i.test((r[cols.amount!] ?? "").trim())) ? "flags"
    : body.some((r) => /^-\s*\d/.test((r[cols.amount!] ?? "").trim())) ? "signed"
    : detectAccount(text).accountKind === "credit_card" ? "card" : "unknown";
  for (let i = headerRow + 1; i < rows.length; i++) {
    const cells = rows[i]!;
    const rawDate = (cells[cols.date!] ?? "").trim();
    if (!rawDate || /opening|closing|total|balance b\/f|carried/i.test(cells.join(" "))) continue;
    let date: string;
    try { date = parseBankDate(rawDate.replace(/\s+\d{1,2}:\d{2}(:\d{2})?\s*(AM|PM)?$/i, "")); }
    catch { continue; } // not a transaction line (footer, notes, page headers)
    try {
      let direction: Direction, amountPaise: number;
      const dr = cols.debit !== undefined ? amountCell(cells[cols.debit]) : null;
      const cr = cols.credit !== undefined ? amountCell(cells[cols.credit]) : null;
      if (dr !== null || cr !== null) {
        if (dr !== null && cr !== null) throw new Error("both debit and credit filled");
        direction = dr !== null ? "debit" : "credit";
        amountPaise = (dr ?? cr)!;
      } else if (cols.amount !== undefined) {
        const raw = (cells[cols.amount] ?? "").trim();
        const flag = (cols.drcr !== undefined ? cells[cols.drcr] ?? "" : "") + " " + raw;
        const v = amountCell(raw);
        if (v === null) throw new Error("no amount");
        if (amountMode === "flags" || amountMode === "card") direction = /\bcr\b|credit/i.test(flag) ? "credit" : "debit";
        else if (amountMode === "signed") direction = /^-/.test(raw) ? "debit" : "credit";
        else throw new Error("can't tell debit from credit (single Amount column with no Dr/Cr marker or sign)");
        amountPaise = v;
      } else throw new Error("no amount");
      if (amountPaise <= 0) throw new Error("zero amount");
      const description = (cells[cols.description!] ?? "").replace(/\s+/g, " ").trim();
      out.push({
        rowNo: i + 1, date, description, direction, amountPaise, cells,
        reference: extractReference(description, cols.reference !== undefined ? cells[cols.reference] : undefined),
        counterparty: extractCounterparty(description),
      });
    } catch (e) {
      errors.push({ rowNo: i + 1, reason: (e as Error).message, cells });
    }
  }
  const dates = out.map((r) => r.date).sort();
  const rowPeriod = dates.length ? { start: dates[0]!, end: dates.at(-1)! } : null;
  return { rows: out, errors, header: rows[headerRow]!, detected: detectAccount(text), period: statedPeriod(text, rowPeriod) ?? rowPeriod };
}
