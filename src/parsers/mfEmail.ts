import { parseRupeesToPaise } from "../money";
import { parseBankDate } from "../time";
import type { ParseResult } from "../types";

// Gmail hands these mails over as plain text: "Label value" lines, *bold* markers, sentences wrapped
// mid-word-gap, sometimes "| Label | value |" tables. Everything is flattened to one line of single
// spaces (no * or |) before matching, so one pattern covers every layout.
const AMT = String.raw`([\d,]+(?:\.\d{1,2})?)`;
const DATE = String.raw`(\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{1,2}[ -][A-Za-z]{3,9}[ -]\d{2,4})`;
const flat = (s: string) => s.replace(/[*|]/g, " ").replace(/\s+/g, " ").trim();
/** Scheme names: drop "(Formerly …)" notes and stray separators. */
const fundName = (s: string) => s.replace(/\((?:formerly|erstwhile)[^)]*\)/gi, " ").replace(/\s+/g, " ").replace(/[\s-]+$/, "").trim();
function date(s: string | undefined): string | null {
  if (!s) return null;
  try { return parseBankDate(s.replace(/\s+/g, "-")); } catch { return null; }
}
const after = (text: string, label: string, value: string) => new RegExp(String.raw`(?:${label})\s*:?\s*₹?\s*${value}`, "i").exec(text)?.[1];

/** INDmoney: the payment mail is the purchase. Allotment and registration mails repeat it, so they are skipped. */
function indmoney(subject: string, text: string): ParseResult {
  const P = "indmoney_email_v1";
  const m = new RegExp(String.raw`auto payment of ₹\s*${AMT} for your \S+ SIP instal{1,2}ment in (.+?) (?:has been|is) (?:received|successful)`, "i").exec(text)
    ?? new RegExp(String.raw`Auto payment for your \S+ SIP instal{1,2}ment of ₹\s*${AMT} in (.+?) is successful`, "i").exec(text);
  if (!m) {
    if (/units allocated|allotment/i.test(subject)) return { type: "ignored", parser: P, reason: "allotment_repeats_payment" };
    if (/auto ?payment|instal{1,2}ment.*success/i.test(subject)) return { type: "unparsed", parser: P, reason: "no_known_indmoney_format" };
    return { type: "ignored", parser: P, reason: "not_a_transaction" };
  }
  const d = date(after(text, "SIP Due Date|Instal{1,2}ment Date", DATE)) ?? date(after(text, "Expected NAV Date", DATE));
  if (!d) return { type: "unparsed", parser: P, reason: "no_date" };
  return { type: "investment", parser: P, inv: {
    fund: fundName(m[2]!), amountPaise: parseRupeesToPaise(m[1]!), txnDate: d, platform: "INDmoney",
    folio: after(text, "Folio (?:ID|Number)", String.raw`(\d+)`) ?? null,
    bankMask: /Attached Bank a\/c [A-Za-z .]*?\(\s*(\d{4})\s*\)/i.exec(text)?.[1] ?? null, reference: null } };
}

/** CAMS sends each fund house's own wording (ICICI table, Bandhan list, Kotak and WhiteOak sentences). */
function cams(subject: string, text: string): ParseResult {
  const P = "cams_email_v1";
  let fund: string | undefined, amt: string | undefined, d: string | undefined;
  let m = new RegExp(String.raw`Scheme Name (.+?) Amount ?\(Rs\.?\) ${AMT}.*?Value Date ${DATE}`, "i").exec(text); // ICICI
  if (m) [fund, amt, d] = [m[1], m[2], m[3]];
  else if ((m = new RegExp(String.raw`trade date of ${DATE}.*?Scheme (.+?) Amount ${AMT}`, "i").exec(text))) [d, fund, amt] = [m[1], m[2], m[3]]; // Bandhan
  else if ((m = new RegExp(String.raw`purchase request in (.+?) for Rs\.? ?${AMT} has been processed at the NAV of [\d.,]+ on ${DATE}`, "i").exec(text))) [fund, amt, d] = [m[1], m[2], m[3]]; // Kotak
  else if ((m = new RegExp(String.raw`Purchase request in (.+?) for Rs\.? ?${AMT} at NAV of Rs\.? ?[\d.,]+ \(NAV Date: ${DATE}\)`, "i").exec(text))) [fund, amt, d] = [m[1], m[2], m[3]]; // WhiteOak
  const txnDate = date(d);
  if (!fund || !amt || !txnDate) {
    if (/purchase|allotment/i.test(subject)) return { type: "unparsed", parser: P, reason: "no_known_cams_format" };
    return { type: "ignored", parser: P, reason: "not_a_transaction" };
  }
  return { type: "investment", parser: P, inv: {
    fund: fundName(fund), amountPaise: parseRupeesToPaise(amt), txnDate, platform: "CAMS",
    folio: /Folio(?: No\.?)? ?(\d{5,})/i.exec(`${subject} ${text}`)?.[1] ?? null, bankMask: null, reference: null } };
}

/** KFintech: Quant lists the amount; Motilal and Mirae only say a SIP was processed (amount stays empty). */
function kfintech(subject: string, text: string): ParseResult {
  const P = "kfintech_email_v1";
  const folio = /Folio (?:Number|No\.?):? ?([X\d]{4,})/i.exec(`${subject} ${text}`)?.[1] ?? null;
  let m = new RegExp(String.raw`Scheme Details (.+?) NAV Date ${DATE}.*?Amount \(Rs\.\)(?: / units)? ${AMT}`, "i").exec(text);
  if (m && date(m[2])) {
    return { type: "investment", parser: P, inv: {
      fund: fundName(m[1]!), amountPaise: parseRupeesToPaise(m[3]!), txnDate: date(m[2])!, platform: "KFintech",
      folio, bankMask: null, reference: after(text, "Transaction Reference Number", String.raw`(\d+)`) ?? null } };
  }
  m = new RegExp(String.raw`Systematic Investment purchase of units in (.+?),? (?:for transaction date|dated) ${DATE}`, "i").exec(text);
  if (m && date(m[2])) {
    return { type: "investment", parser: P, inv: {
      fund: fundName(m[1]!), amountPaise: null, txnDate: date(m[2])!, platform: "KFintech", folio, bankMask: null, reference: null } };
  }
  if (/purchase|SIP Transaction|allotment/i.test(subject) && !/request received/i.test(subject)) return { type: "unparsed", parser: P, reason: "no_known_kfintech_format" };
  return { type: "ignored", parser: P, reason: "not_a_transaction" };
}

export function parseMfEmail(sender: string, subject: string, body: string): ParseResult {
  const text = flat(body);
  if (/@(?:transactions\.)?indmoney\.com/i.test(sender)) return indmoney(subject, text);
  if (/@camsonline\.com/i.test(sender)) return cams(subject, text);
  if (/@kfintech\.com/i.test(sender)) return kfintech(subject, text);
  return { type: "ignored", parser: "mf_email_v1", reason: "sender_not_allowlisted" };
}

/** Gmail senders that may carry investment confirmations. */
export const MF_SENDER = /@(?:transactions\.)?indmoney\.com|@camsonline\.com|@kfintech\.com/i;
