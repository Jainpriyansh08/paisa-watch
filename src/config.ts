import type { Db } from "./db";

/** Every personal value is configurable via the `settings` table; these are only defaults. */
export interface Config {
  salaryDay: number;
  /** When a month has no `salaryDay` (e.g. Feb 29/30/31): use its last day, or the 1st of next month. */
  shortMonthRule: "last_day" | "next_month_first";
  /** Total controllable cash outflow ceiling per salary cycle (expenses + EMIs − refunds). */
  cycleLimitPaise: number;
  thresholds: number[];
  /** Fragments of the user's own name as banks print it, to spot self-transfers. */
  ownNames: string[];
  employerPatterns: string[];
  rentPatterns: string[];
  emiPatterns: string[];
  investmentPatterns: string[];
  cardPaymentPatterns: string[];
  /** Alerts are only "live" when the transaction date is within this many days of receipt. */
  liveWindowDays: number;
  /** A source with no contact for this long is reported stale. */
  staleAfterMinutes: { gmail: number };
  /** Typical take-home; credits of at least 80% of it into savings are treated as salary. */
  expectedSalaryPaise: number;
  /** Salary landing this many days before/after the expected date moves the cycle boundary. */
  salaryWindowDays: number;
  /** Money held back from Safe to Spend as a cushion. */
  bufferPaise: number;
  /** /afford suggests a 24-hour pause for discretionary purchases at or above this. */
  pauseThresholdPaise: number;
  /** Category caps: a quiet heads-up becomes loud when crossing this share of the cap. */
  categoryWarnAt: number;
}

export const DEFAULT_CONFIG: Config = {
  salaryDay: 29,
  shortMonthRule: "last_day",
  cycleLimitPaise: 150_000_00,
  thresholds: [0.5, 0.75, 0.9, 1.0],
  ownNames: [],
  employerPatterns: [],
  rentPatterns: [],
  emiPatterns: ["FIBE", "EMI", "LOAN", "NACH"],
  investmentPatterns: ["ZERODHA", "GROWW", "MUTUAL FUND", "ICCL", "INDIAN CLEARING", "BSE LIMITED", "NSE CLEARING", "KUVERA", "COIN BY", "SIP"],
  cardPaymentPatterns: ["CREDIT CARD", "CC PAYMENT", "CCPAYMENT", "CARD PAYMENT", "CRED CLUB", "CRED.CLUB", "IDFC FIRST BANK CARD"],
  liveWindowDays: 2,
  staleAfterMinutes: { gmail: 30 },
  expectedSalaryPaise: 300_000_00,
  salaryWindowDays: 5,
  bufferPaise: 0,
  pauseThresholdPaise: 5_000_00,
  categoryWarnAt: 0.8,
};

export async function loadConfig(db: Db): Promise<Config> {
  const rows = await db.all<{ key: string; value: string }>("SELECT key, value FROM settings");
  const cfg: Record<string, unknown> = { ...DEFAULT_CONFIG };
  for (const r of rows) {
    if (r.key in cfg) cfg[r.key] = JSON.parse(r.value);
  }
  return cfg as unknown as Config;
}

export async function saveSetting(db: Db, key: keyof Config, value: unknown): Promise<void> {
  await db.run(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    key, JSON.stringify(value));
}
