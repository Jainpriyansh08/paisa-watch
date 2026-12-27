import { parseRupeesToPaise } from "../money";
import { parseBankDate } from "../time";
import type { ParseResult } from "../types";

const P = "sbi_email_v1";
const AMT = String.raw`([\d,]+(?:\.\d{1,2})?)`;

// "Your A/C XXXXX769967 has credit for UPI/DRC/111548174184/22122026/ of Rs 400.00 on 23/12/26. Avl Bal Rs 25,085.68.-SBI"
// SBI emails credits only; UPI debits arrive by SMS (or the monthly statement). "has debit" is accepted in case it appears.
const CBS = new RegExp(String.raw`A\/C\s+X*\d*?(\d{4})\s+has\s+(credit|debit)\s+for\s+(.+?)\s+of\s+Rs\.?\s*${AMT}\s+on\s+(\d{1,2}\/\d{1,2}\/\d{2,4})`, "i");
// "Credited to Your A/c: XX9967 Amount: INR 1.00 UTR No.: HDFCH01479108725 Date: 16/12/2026 Sent by: BSE CLEARING LIMITED Sender Bank IFSC: …"
const NEFT = new RegExp(String.raw`Credited to Your A\/c:\s*X*\d*?(\d{4})\s+Amount:\s*INR\s*${AMT}\s+UTR No\.?:\s*([A-Z0-9]+)\s+Date:\s*(\d{1,2}\/\d{1,2}\/\d{4})(?:\s+Sent by:\s*(.+?)\s+(?:Sender Bank|$))?`, "i");

export function parseSbiEmail(subject: string, body: string): ParseResult {
  const text = body.replace(/\s+/g, " ");
  let m = CBS.exec(text);
  if (m) {
    const credit = m[2]!.toLowerCase() === "credit";
    const via = m[3]!;
    const ref = /\b(\d{12})\b/.exec(via)?.[1] ?? /(?:NEFT|IMPS|RTGS)\W+([A-Z0-9]{10,22})/i.exec(via)?.[1] ?? null;
    return { type: "txn", parser: P, txn: {
      accountKind: "savings", institution: "SBI", accountMask: m[1]!, direction: credit ? "credit" : "debit",
      amountPaise: parseRupeesToPaise(m[4]!), txnDate: parseBankDate(m[5]!), txnTime: null,
      counterparty: null, reference: ref, hint: credit ? "transfer_in" : "upi", confidence: "high" } };
  }
  m = NEFT.exec(text);
  if (m) {
    return { type: "txn", parser: P, txn: {
      accountKind: "savings", institution: "SBI", accountMask: m[1]!, direction: "credit",
      amountPaise: parseRupeesToPaise(m[2]!), txnDate: parseBankDate(m[4]!), txnTime: null,
      counterparty: m[5]?.trim() || null, reference: m[3]!, hint: "transfer_in", confidence: "high" } };
  }
  if (/statement|reward|points|offer|yono|bills? could/i.test(subject)) return { type: "ignored", parser: P, reason: "not_a_transaction" };
  return { type: "unparsed", parser: P, reason: "no_known_sbi_format" };
}
