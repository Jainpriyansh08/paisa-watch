import type { Config } from "./config";
import type { Db } from "./db";
import type { Bucket, Kind } from "./types";
import { containsAny, containsTerm } from "./text";

export interface Category { bucket: Bucket; category: string; source: string; kind?: Kind }
export interface Rule { pattern: string; bucket: Bucket; category: string; kind?: Kind | null; priority?: number }

/** Seed rules. Deliberately conservative; anything unknown goes to review, not a guess. */
export const SEED_RULES: Rule[] = [
  { pattern: "INSTAMART", bucket: "needs", category: "Groceries" },
  { pattern: "BLINKIT", bucket: "needs", category: "Groceries" },
  { pattern: "ZEPTO", bucket: "needs", category: "Groceries" },
  { pattern: "BIGBASKET", bucket: "needs", category: "Groceries" },
  { pattern: "SWIGGY", bucket: "wants", category: "Food delivery" },
  { pattern: "ZOMATO", bucket: "wants", category: "Food delivery" },
  { pattern: "STARBUCKS", bucket: "wants", category: "Coffee" },
  { pattern: "BLUE TOKAI", bucket: "wants", category: "Coffee" },
  { pattern: "THIRD WAVE", bucket: "wants", category: "Coffee" },
  { pattern: "UBER", bucket: "needs", category: "Transport" },
  { pattern: "OLA", bucket: "needs", category: "Transport" },
  { pattern: "RAPIDO", bucket: "needs", category: "Transport" },
  { pattern: "PETROL", bucket: "needs", category: "Fuel" },
  { pattern: "FUEL", bucket: "needs", category: "Fuel" },
  { pattern: "HPCL", bucket: "needs", category: "Fuel" },
  { pattern: "BPCL", bucket: "needs", category: "Fuel" },
  { pattern: "INDIAN OIL", bucket: "needs", category: "Fuel" },
  { pattern: "NETFLIX", bucket: "fixed", category: "Subscriptions" },
  { pattern: "SPOTIFY", bucket: "fixed", category: "Subscriptions" },
  { pattern: "GOOGLE PLAY", bucket: "fixed", category: "Subscriptions" },
  { pattern: "YOUTUBE", bucket: "fixed", category: "Subscriptions" },
  { pattern: "APPLE.COM", bucket: "fixed", category: "Subscriptions" },
  { pattern: "COURSERA", bucket: "wants", category: "Learning" },
  { pattern: "UDEMY", bucket: "wants", category: "Learning" },
  { pattern: "AMAZON", bucket: "wants", category: "Shopping" },
  { pattern: "FLIPKART", bucket: "wants", category: "Shopping" },
  { pattern: "MYNTRA", bucket: "wants", category: "Shopping" },
  { pattern: "AJIO", bucket: "wants", category: "Shopping" },
  { pattern: "NYKAA", bucket: "wants", category: "Shopping" },
  { pattern: "MAKEMYTRIP", bucket: "wants", category: "Travel" },
  { pattern: "GOIBIBO", bucket: "wants", category: "Travel" },
  { pattern: "IRCTC", bucket: "wants", category: "Travel" },
  { pattern: "INDIGO", bucket: "wants", category: "Travel" },
  { pattern: "APOLLO", bucket: "needs", category: "Healthcare" },
  { pattern: "PHARM", bucket: "needs", category: "Healthcare" },
  { pattern: "1MG", bucket: "needs", category: "Healthcare" },
  { pattern: "AIRTEL", bucket: "fixed", category: "Utilities" },
  { pattern: "JIO", bucket: "fixed", category: "Utilities" },
  { pattern: "BESCOM", bucket: "fixed", category: "Utilities" },
];

const KIND_DEFAULTS: Partial<Record<Kind, { bucket: Bucket; category: string }>> = {
  income: { bucket: "income", category: "Other income" },
  transfer: { bucket: "transfer", category: "Own-account transfer" },
  card_settlement: { bucket: "transfer", category: "Credit card bill payment" },
  investment: { bucket: "savings", category: "Investments" },
  debt_payment: { bucket: "fixed", category: "Loan EMI" },
};

function matchRule(m: string, rules: Rule[]): Rule | undefined {
  if (!m.trim()) return undefined;
  return [...rules]
    .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100) || b.pattern.length - a.pattern.length)
    .find((r) => containsTerm(m, r.pattern));
}

/**
 * Hierarchy: user rule > kind default (income/transfer/settlement/investment/EMI) > configured rent/employer
 * > seed merchant rule > uncategorised. Refunds/reversals inherit the merchant's category so they net against it.
 */
export function categorise(merchant: string | null, kind: Kind, cfg: Config, userRules: Rule[]): Category {
  const m = merchant ?? "";
  const user = matchRule(m, userRules);
  if (user) return { bucket: user.bucket, category: user.category, source: "user_rule", kind: user.kind ?? undefined };

  if (kind === "income" && containsAny(m, cfg.employerPatterns)) {
    return { bucket: "income", category: "Salary", source: "config" };
  }
  const kd = KIND_DEFAULTS[kind];
  if (kd) return { ...kd, source: "kind_default" };

  if (containsAny(m, cfg.rentPatterns)) {
    return { bucket: "fixed", category: "Rent", source: "config" };
  }
  const seed = matchRule(m, SEED_RULES);
  if (seed) return { bucket: seed.bucket, category: seed.category, source: "seed_rule" };
  if (kind === "refund" || kind === "reversal") return { bucket: "adjustment", category: "Refund", source: "kind_default" };
  return { bucket: "uncategorised", category: "Uncategorised", source: "default" };
}

export async function loadUserRules(db: Db): Promise<Rule[]> {
  return db.all<Rule>("SELECT pattern, bucket, category, kind, priority FROM category_rules");
}

/** One-tap choices offered in Telegram. Index is part of callback data — append only, never reorder. */
export const CATEGORY_MENU: Array<{ label: string; bucket: Bucket; category: string; kind?: Kind }> = [
  { label: "🛒 Groceries", bucket: "needs", category: "Groceries" },
  { label: "🍽 Eating out", bucket: "wants", category: "Eating out" },
  { label: "🛵 Food delivery", bucket: "wants", category: "Food delivery" },
  { label: "☕ Coffee", bucket: "wants", category: "Coffee" },
  { label: "🛍 Shopping", bucket: "wants", category: "Shopping" },
  { label: "🚕 Transport", bucket: "needs", category: "Transport" },
  { label: "💡 Bills", bucket: "fixed", category: "Utilities" },
  { label: "💊 Health", bucket: "needs", category: "Healthcare" },
  { label: "🎬 Fun", bucket: "wants", category: "Entertainment" },
  { label: "🎁 Gifts/people", bucket: "wants", category: "Gifts & people" },
  { label: "🏠 Rent", bucket: "fixed", category: "Rent" },
  { label: "↔️ My own transfer", bucket: "transfer", category: "Own-account transfer", kind: "transfer" },
];

/** Gateway or bank names that hide the real merchant: never turn these into "always" rules. */
export const GENERIC_MERCHANTS = /^(ICICI|HDFC|AXIS|SBI|BANK|PAYU|RAZORPAY|CASHFREE|PAYTM|BILLDESK|CCAVENUE|PHONEPE|GPAY|GOOGLE PAY|UPI)\b/i;
