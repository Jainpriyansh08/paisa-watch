import { parseRupeesToPaise } from "../money";
import { parseBankDate } from "../time";
import type { ParseResult, ParsedTxn } from "../types";

/** Never store or process one-time passwords or similar secrets. */
const SECRET = /\bOTP\b|one[\s-]?time password|verification code|\bCVV\b|\bMPIN\b|\bUPI PIN\b/i;
/** Messages that deliver a code ("123456 is your OTP", "OTP for txn …") — always secret. */
const OTP_DELIVERY = /\b\d{4,8}\b[^.]{0,30}\b(is|as) (your|the)\b[^.]{0,20}\b(otp|one[\s-]?time password|verification code)|\b(otp|one[\s-]?time password|verification code)\b[^.]{0,15}\b(is|:)\s*\d{4,8}|\botp for\b/i;
/** A transaction that did not go through — not a disclaimer that merely mentions failure. */
const FAILED = /\b(transaction|txn|payment|transfer|request)\b.{0,60}?\b(has|have|was|is)\s+(failed|declined|unsuccessful)\b|\b(failed|declined|unsuccessful)\s+(transaction|txn|payment)\s+(of|for)\b/i;

const AMT = String.raw`(?:Rs\.?|INR|₹)?\s*([\d,]+(?:\.\d{1,2})?)`;

// SBI UPI formats seen in the wild (to be confirmed against the user's own SMS):
//  "Dear UPI user A/C X1234 debited by 20.0 on date 19Nov26 trf to NAME Refno 512345678901. If not u? call ... -SBI"
//  "Dear SBI UPI User, ur A/cX1234 debited by Rs20 on 19Nov26 transfer to NAME Ref No 512345678901. ... -SBI"
//  "Dear SBI UPI User, ur A/cX1234 credited by Rs500 on 19Nov26 by (Ref no 512345678901)"
const SBI = new RegExp(
  String.raw`A\/c\s*X*(\d{4}).{0,4}?(debited|credited)\s+(?:by|for|with)\s+${AMT}\s+on\s+(?:date\s+)?(\d{1,2}[A-Za-z]{3}\d{2,4}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4})(.*)`, "i");
const REF = /Ref\s*(?:no|No|num)?\.?\s*:?\s*(\d{12})/i;
const COUNTERPARTY = /(?:trf to|transfer to|transfer from|trf from|to|from)\s+(.+?)\s+(?:Ref|\(Ref|on\s)/i;

// IDFC FIRST savings SMS: exact format not yet confirmed — generic, marked medium confidence.
const IDFC_SB = new RegExp(
  String.raw`(?:A\/C|a\/c|account)\s*(?:no\.?\s*)?X*(\d{4})\s*(?:is|has been)?\s*(debited|credited)\s*(?:with|by|for)?\s*${AMT}(.*)`, "i");
const ANY_DATE = /(\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{1,2}[\s-]?[A-Za-z]{3}[\s-]?\d{2,4})/;
const ANY_REF = /(?:UPI|IMPS|NEFT|RTGS|RRN|Ref(?:erence)?(?:\s*No)?)[\s:.#\/-]*([A-Z0-9]{10,22})/i;

function isSbi(sender: string, text: string): boolean {
  return /SBI/i.test(sender) || /-\s*SBI\b|\bSBI\b/i.test(text);
}
function isIdfc(sender: string, text: string): boolean {
  return /IDFC/i.test(sender) || /IDFC/i.test(text);
}

export function parseSms(senderIn: string | null | undefined, body: string): ParseResult {
  const sender = senderIn ?? "";
  const text = body.replace(/\s+/g, " ").trim();
  // Real debit/credit alerts often end with "Never share your OTP/PIN" or mention failed transactions in a
  // disclaimer — those must still be recorded. Only messages that are *about* an OTP / a failure are dropped.
  const moneyMoved = /\b(debited|credited)\b\s+(?:by|with|for)?\s*(?:Rs\.?|INR|₹)?\s*[\d,]+/i.test(text);
  if (SECRET.test(text) && (!moneyMoved || OTP_DELIVERY.test(text))) {
    return { type: "ignored", parser: "sms_guard", reason: "secret_content", redact: true };
  }
  if (FAILED.test(text) && !/revers|refund/i.test(text)) {
    return { type: "ignored", parser: "sms_guard", reason: "failed_transaction" };
  }

  if (isSbi(sender, text)) {
    const m = SBI.exec(text);
    if (!m) return { type: "unparsed", parser: "sbi_sms_v1", reason: "no_known_sbi_format" };
    const tail = m[5] ?? "";
    const credit = m[2]!.toLowerCase() === "credited";
    const reversal = credit && /revers|refund/i.test(text);
    const txn: ParsedTxn = {
      accountKind: "savings", institution: "SBI", accountMask: m[1]!, direction: credit ? "credit" : "debit",
      amountPaise: parseRupeesToPaise(m[3]!), txnDate: parseBankDate(m[4]!), txnTime: null,
      counterparty: COUNTERPARTY.exec(tail)?.[1]?.trim() ?? null,
      reference: REF.exec(text)?.[1] ?? null,
      hint: reversal ? "reversal" : credit ? "transfer_in" : "upi",
      confidence: "high",
    };
    return { type: "txn", parser: "sbi_sms_v1", txn };
  }

  if (isIdfc(sender, text)) {
    if (/credit card/i.test(text)) {
      // Card purchases are captured from Gmail alerts; counting card SMS too would double-count.
      return { type: "ignored", parser: "idfc_sms_v0", reason: "card_sms_covered_by_gmail" };
    }
    const m = IDFC_SB.exec(text);
    if (!m) return { type: "unparsed", parser: "idfc_sms_v0", reason: "no_known_idfc_format" };
    const dm = ANY_DATE.exec(m[4] ?? text);
    if (!dm) return { type: "unparsed", parser: "idfc_sms_v0", reason: "no_date" };
    const credit = m[2]!.toLowerCase() === "credited";
    return { type: "txn", parser: "idfc_sms_v0", txn: {
      accountKind: "savings", institution: "IDFC FIRST", accountMask: m[1]!, direction: credit ? "credit" : "debit",
      amountPaise: parseRupeesToPaise(m[3]!), txnDate: parseBankDate(dm[1]!.replace(/\s/g, "-")), txnTime: null,
      counterparty: /\b(?:to|from|towards|by)\s+([A-Za-z][A-Za-z0-9 .&'-]{1,60}?)\s*(?:\b(?:IMPS|NEFT|RTGS|UPI|Ref|RRN|on|Avl|Avbl|Bal)\b|[.,;]|$)/i.exec(m[4] ?? "")?.[1]?.trim() ?? null,
      reference: ANY_REF.exec(text)?.[1] ?? null,
      hint: credit ? "transfer_in" : "transfer_out", confidence: "medium" } };
  }

  return { type: "ignored", parser: "sms_guard", reason: "unknown_sender" };
}
