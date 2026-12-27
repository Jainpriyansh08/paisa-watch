import { parseRupeesToPaise } from "../money";
import { parseBankDate } from "../time";
import type { ParseResult } from "../types";

const AMT = String.raw`([\d,]+(?:\.\d{1,2})?)`;
const clean = (s: string) => s.replace(/[*|]/g, " ").replace(/\s+/g, " ").trim();
/** Table rows in these mails flatten to "| Label | value |"; read the value after a label. */
function cell(text: string, label: RegExp): string | null {
  const m = new RegExp(String.raw`${label.source}\s*\|?\s*\*?([^|*]+?)\*?\s*\|`, "i").exec(text);
  return m ? clean(m[1]!) : null;
}

/** INDmoney: "Congrats! SIP Auto Payment of ₹250.00 is successful. … instalment in HDFC Multi Cap Fund Direct Growth has been received …" */
function indmoney(subject: string, text: string): ParseResult {
  const P = "indmoney_email_v1";
  const m = /auto payment of\s*₹\s*([\d,]+(?:\.\d{1,2})?)\s+for your\s+\w+\s+SIP (?:instalment|installment) in\s+(.+?)\s+(?:has been|is) (?:received|successful)/i.exec(text)
    ?? /Auto payment for your\s+\w+\s+SIP (?:installment|instalment) of\s*₹\s*([\d,]+(?:\.\d{1,2})?)\s+in\s+(.+?)\s+is successful/i.exec(text);
  if (!m) {
    if (/reminder|upcoming|due on|non-business|market|closed|holiday/i.test(subject)) return { type: "ignored", parser: P, reason: "not_a_transaction" };
    return { type: "unparsed", parser: P, reason: "no_known_indmoney_format" };
  }
  const due = cell(text, /SIP Due Date/);
  const date = due ? parseBankDate(due.replace(/\s+/g, "-")) : null;
  if (!date) return { type: "unparsed", parser: P, reason: "no_date" };
  return { type: "investment", parser: P, inv: {
    fund: clean(m[2]!), amountPaise: parseRupeesToPaise(m[1]!), txnDate: date, platform: "INDmoney",
    folio: cell(text, /Folio ID/), bankMask: /Attached Bank a\/c\s*\|[^|]*?\*+(\d{4})\)/i.exec(text)?.[1] ?? null, reference: null } };
}

/** CAMS (e.g. ICICI Prudential): "| Scheme Name | *…* | Amount(Rs.) | *400.00* | … | Value Date | *24-Dec-2026* |" */
function cams(subject: string, text: string): ParseResult {
  const P = "cams_email_v1";
  const fund = cell(text, /Scheme Name/), amt = cell(text, /Amount\s*\(Rs\.?\)/), date = cell(text, /Value Date/);
  if (!fund || !amt || !date) {
    if (!/purchase|allotment|investment/i.test(subject)) return { type: "ignored", parser: P, reason: "not_a_transaction" };
    return { type: "unparsed", parser: P, reason: "no_known_cams_format" };
  }
  return { type: "investment", parser: P, inv: {
    fund, amountPaise: parseRupeesToPaise(amt), txnDate: parseBankDate(date), platform: "CAMS",
    folio: cell(text, /Folio No/), bankMask: null, reference: null } };
}

/** KFintech: Quant prints a table with the amount; Motilal prints a sentence without one. */
function kfintech(subject: string, text: string): ParseResult {
  const P = "kfintech_email_v1";
  const fund = cell(text, /Scheme Details/), amt = cell(text, /Amount \(Rs\.\)(?:\s*\/\s*units)?/), date = cell(text, /NAV Date/);
  if (fund && amt && date && /^[\d,.]+$/.test(amt)) {
    return { type: "investment", parser: P, inv: {
      fund, amountPaise: parseRupeesToPaise(amt), txnDate: parseBankDate(date), platform: "KFintech",
      folio: /Folio (?:Number|No\.?)\s*([X\d]+)/i.exec(text)?.[1] ?? null, bankMask: null, reference: cell(text, /Transaction Reference Number/) } };
  }
  const m = /Systematic Investment Purchase of units in\s+(.+?)\s+for transaction date\s+(\d{1,2}\/\d{1,2}\/\d{4})/i.exec(text);
  if (m) {
    return { type: "investment", parser: P, inv: {
      fund: clean(m[1]!), amountPaise: null, txnDate: parseBankDate(m[2]!), platform: "KFintech",
      folio: /folio no:?\s*(\d+)/i.exec(text)?.[1] ?? null, bankMask: null, reference: null } };
  }
  if (!/purchase|SIP|allotment/i.test(subject)) return { type: "ignored", parser: P, reason: "not_a_transaction" };
  return { type: "unparsed", parser: P, reason: "no_known_kfintech_format" };
}

export function parseMfEmail(sender: string, subject: string, body: string): ParseResult {
  const text = body.replace(/\s+/g, " ");
  if (/@(?:transactions\.)?indmoney\.com/i.test(sender)) return indmoney(subject, text);
  if (/@camsonline\.com/i.test(sender)) return cams(subject, text);
  if (/@kfintech\.com/i.test(sender)) return kfintech(subject, text);
  return { type: "ignored", parser: "mf_email_v1", reason: "sender_not_allowlisted" };
}

/** Gmail senders that may carry investment confirmations. */
export const MF_SENDER = /@(?:transactions\.)?indmoney\.com|@camsonline\.com|@kfintech\.com/i;
