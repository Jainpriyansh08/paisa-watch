import type { Config } from "./config";
import type { Kind, ParsedTxn } from "./types";

import { containsAny as has } from "./text";

/**
 * Accounting kind. Rules:
 *  - Card purchases are expenses when they happen; paying the card bill is a card_settlement (never spend).
 *  - Money between own accounts is a transfer (neither spend nor income).
 *  - Investments reduce cash but are not consumption.
 *  - EMIs are debt_payment: they count toward cash outflow budgets.
 */
export function classifyKind(p: ParsedTxn, rawText: string, cfg: Config): Kind {
  const cp = p.counterparty ?? "";
  const ctx = `${cp} ${rawText}`;
  if (p.accountKind === "credit_card") {
    if (p.direction === "debit") return "expense";
    if (p.hint === "card_payment_received") return "card_settlement";
    return "refund";
  }
  if (p.hint === "reversal") return "reversal";
  if (p.direction === "debit") {
    if (has(ctx, cfg.cardPaymentPatterns)) return "card_settlement";
    if (cp && has(cp, cfg.ownNames)) return "transfer";
    if (has(ctx, cfg.investmentPatterns)) return "investment";
    if (has(ctx, cfg.emiPatterns)) return "debt_payment";
    return "expense";
  }
  if (cp && has(cp, cfg.ownNames)) return "transfer";
  return "income";
}

/** Signed effect on "cash outflow" budgets (paise). Positive = counts as spending. */
export function outflowEffect(kind: Kind, direction: "debit" | "credit", amountPaise: number): number {
  if ((kind === "expense" || kind === "debt_payment") && direction === "debit") return amountPaise;
  if ((kind === "refund" || kind === "reversal") && direction === "credit") return -amountPaise;
  return 0;
}
