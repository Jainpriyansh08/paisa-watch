export type Source = "gmail" | "sms" | "statement" | "manual";
export type Direction = "debit" | "credit";
export type Kind =
  | "expense" | "refund" | "income" | "transfer" | "card_settlement"
  | "investment" | "debt_payment" | "reversal" | "unknown";
export type Bucket = "needs" | "wants" | "fixed" | "savings" | "transfer" | "income" | "adjustment" | "uncategorised";

export interface RawInput {
  source: Source;
  sourceEventId: string;
  sender?: string | null;
  subject?: string | null;
  body: string;
  receivedAt: string; // ISO UTC
  live: boolean;
}

/** What a parser extracts. Only facts present in the message; nothing invented. */
export interface ParsedTxn {
  accountKind: "credit_card" | "savings";
  institution: "IDFC FIRST" | "SBI";
  accountMask: string; // last 4
  direction: Direction;
  amountPaise: number;
  txnDate: string;
  txnTime: string | null;
  counterparty: string | null; // merchant or payee as printed
  reference: string | null;
  /** Parser-level hint about what this is; final accounting kind is decided by classify(). */
  hint: "purchase" | "refund" | "card_payment_received" | "transfer_in" | "transfer_out" | "upi" | "reversal" | "other";
  confidence: "high" | "medium" | "low";
}

export type ParseResult =
  | { type: "txn"; parser: string; txn: ParsedTxn }
  | { type: "ignored"; parser: string; reason: string; redact?: boolean }
  | { type: "unparsed"; parser: string; reason: string }
  | { type: "investment"; parser: string; inv: ParsedInvestment };

/**
 * A mutual-fund purchase confirmed by the fund house or the platform (CAMS, KFintech, INDmoney).
 * Kept in its own table, never in the ledger: the money leaving the bank is already a ledger row
 * (from SMS or a statement), so recording it again would double count.
 */
export interface ParsedInvestment {
  fund: string;              // scheme name as printed
  amountPaise: number | null; // some fund houses omit the amount; another email for the same SIP usually has it
  txnDate: string;           // NAV / value / instalment date
  platform: string;          // "INDmoney", "CAMS", "KFintech"
  folio: string | null;
  bankMask: string | null;   // last 4 of the paying bank account, when printed
  reference: string | null;
}
