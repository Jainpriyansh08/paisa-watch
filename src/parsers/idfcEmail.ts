import { parseRupeesToPaise } from "../money";
import { parseBankDate } from "../time";
import type { ParseResult } from "../types";

const P = "idfc_email_v1";
const AMT = String.raw`([\d,]+(?:\.\d{1,2})?)`;

const SPEND = new RegExp(
  // Two wordings seen: "INR 1.00 spent on your …" and (2026) "INR 258.00 was spent using your …",
  // the latter followed by "at 11:05 AM".
  String.raw`INR\s*${AMT}\s+(?:was\s+)?spent\s+(?:on|using)\s+your IDFC FIRST BANK Credit Card ending\s+X+(\d{4})\s+at\s+(.+?)\s+on\s+(\d{1,2}\s+[A-Za-z]{3}\s+\d{4})(?:\s+at\s+(\d{1,2}):(\d{2})\s*(AM|PM)?)?`, "i");

/** "11:05" + "PM" → "23:05:00"; null when the mail has no time. */
function clock(h?: string, m?: string, ap?: string): string | null {
  if (!h || !m) return null;
  let hh = Number(h);
  if (hh > 23 || Number(m) > 59) return null;
  if (ap) {
    if (hh < 1 || hh > 12) return null;
    hh = (hh % 12) + (ap.toUpperCase() === "PM" ? 12 : 0);
  }
  return `${String(hh).padStart(2, "0")}:${m}:00`;
}
const REFUND = new RegExp(
  String.raw`Transaction of INR\s*${AMT}\s+made at\s*(.*?)\s*on\s+(\d{2}-\d{2}-\d{4})\s+has been refunded to your IDFC FIRST Bank Credit Card ending\s+X+(\d{4})`, "i");
const PAYMENT = new RegExp(
  String.raw`Payment of Rs\.?\s*${AMT}\s+was received on your .*?Credit Card ending with\s+X+(\d{4})\s+on\s+(\d{1,2}\s+[A-Za-z]{3}\s+\d{4})`, "i");
const SAVINGS = new RegExp(
  String.raw`A\/C\s+X+(\d{4})\s+has been (credited|debited) with INR\s*${AMT}\s+on\s+(\d{2}-\d{2}-\d{4})\s+(\d{2}:\d{2}:\d{2})\s+vide\s+(\w+)\s+payment reference\s+([A-Z0-9]+)(?:\s+(?:received from|to)\s+(.+?))?(?:\.|\s{2}|$)`, "i");

/** Non-transaction IDFC mails we deliberately skip (not errors). */
const NON_TXN = [
  /declined/i, /incorrect login/i, /PIN validation/i, /payment due/i, /statement/i, /offer|off on|cashback|%\s*off/i,
];

export function parseIdfcEmail(subject: string, body: string): ParseResult {
  const text = body.replace(/\s+/g, " ");
  let m = SPEND.exec(text);
  if (m) {
    return { type: "txn", parser: P, txn: {
      accountKind: "credit_card", institution: "IDFC FIRST", accountMask: m[2]!, direction: "debit",
      amountPaise: parseRupeesToPaise(m[1]!), txnDate: parseBankDate(m[4]!), txnTime: clock(m[5], m[6], m[7]),
      counterparty: m[3]!.trim(), reference: null, hint: "purchase", confidence: "high" } };
  }
  m = REFUND.exec(text);
  if (m) {
    return { type: "txn", parser: P, txn: {
      accountKind: "credit_card", institution: "IDFC FIRST", accountMask: m[4]!, direction: "credit",
      amountPaise: parseRupeesToPaise(m[1]!), txnDate: parseBankDate(m[3]!), txnTime: null,
      counterparty: m[2]!.trim() || null, reference: null, hint: "refund", confidence: "high" } };
  }
  m = PAYMENT.exec(text);
  if (m) {
    return { type: "txn", parser: P, txn: {
      accountKind: "credit_card", institution: "IDFC FIRST", accountMask: m[2]!, direction: "credit",
      amountPaise: parseRupeesToPaise(m[1]!), txnDate: parseBankDate(m[3]!), txnTime: null,
      counterparty: null, reference: null, hint: "card_payment_received", confidence: "high" } };
  }
  m = SAVINGS.exec(text);
  if (m) {
    const credit = m[2]!.toLowerCase() === "credited";
    return { type: "txn", parser: P, txn: {
      accountKind: "savings", institution: "IDFC FIRST", accountMask: m[1]!, direction: credit ? "credit" : "debit",
      amountPaise: parseRupeesToPaise(m[3]!), txnDate: parseBankDate(m[4]!), txnTime: m[5]!,
      counterparty: m[8]?.trim() || null, reference: m[7]!, hint: credit ? "transfer_in" : "transfer_out",
      confidence: "high" } };
  }
  if (NON_TXN.some((r) => r.test(subject) || r.test(text.slice(0, 200)))) {
    return { type: "ignored", parser: P, reason: "not_a_transaction" };
  }
  return { type: "unparsed", parser: P, reason: "no_known_idfc_format" };
}
