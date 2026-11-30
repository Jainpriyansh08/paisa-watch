import { beforeEach, describe, expect, it } from "vitest";
import { cron, type AppDeps, type Env } from "../src/app";
import { saveSetting } from "../src/config";
import type { Db } from "../src/db";
import * as F from "./helpers";

const SECRETS: Env = {
  TELEGRAM_BOT_TOKEN: "123:fake", TELEGRAM_CHAT_ID: "999", TELEGRAM_WEBHOOK_SECRET: "tg-secret-0123456789abcdef",
  SMS_INGEST_TOKEN: "sms-token-0123456789abcdef", GMAIL_HMAC_SECRET: "gmail-hmac-0123456789abcdef", API_TOKEN: "api-token-0123456789abcdef",
};

let inner: Db, d: AppDeps, now: Date, sends: string[];

beforeEach(async () => {
  inner = F.makeDb(); sends = []; now = new Date("2026-11-20T12:00:00Z");
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const b = JSON.parse(String(init?.body ?? "{}"));
    const method = url.split("/").pop()!;
    if (method === "sendMessage" || method === "editMessageText") sends.push(String(b.text));
    return Response.json({ ok: true, result: {} });
  }) as unknown as typeof fetch;
  d = { db: inner, env: SECRETS, fetchFn, now: () => now, newId: F.seqId };
  const t = F.testConfig();
  for (const k of ["ownNames", "rentPatterns"] as const) await saveSetting(inner, k, t[k]);
});

/** Insert a ledger row directly. */
async function txn(date: string, paise: number, merchant: string, over: { kind?: string; category?: string; bucket?: string; direction?: string } = {}) {
  const id = F.seqId();
  await inner.run(`INSERT OR IGNORE INTO accounts (id, kind, institution, mask, created_at) VALUES (?, 'savings', 'SBI', '0003', ?)`, "sbi_sb_0003", now.toISOString());
  await inner.run(`INSERT INTO transactions (id, account_id, direction, amount_paise, txn_date, kind, merchant, merchant_raw, bucket, category, status, first_seen_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,'confirmed',?,?)`, id, "sbi_sb_0003", over.direction ?? "debit", paise, date, over.kind ?? "expense",
    merchant, merchant, over.bucket ?? "wants", over.category ?? "Shopping", now.toISOString(), now.toISOString());
  return id;
}
const salary = (date: string) => txn(date, 300_000_00, "ACME", { kind: "income", direction: "credit", category: "Salary", bucket: "income" });
/** Run the every-10-minutes maintenance cron in slot 2 (UTC minute :20 or :50) on an IST date. */
async function slot2(date: string, minute: "20" | "50" = "20") {
  now = new Date(`${date}T06:${minute}:00Z`);
  await cron(d, "*/10 * * * *");
}
const reviews = () => sends.filter((s) => s.startsWith("🧾"));

describe("cycle review with a late salary (salaryDay 29, window 5 days)", () => {
  it("waits out the whole window, so a salary on its last day gives exactly one review", async () => {
    await txn("2026-11-10", 5_000_00, "AMAZON");
    // Expected boundary 29 Nov; no salary yet. Runs up to and including the last day of the window send nothing.
    for (const day of ["2026-11-29", "2026-12-01", "2026-12-03", "2026-12-04"]) await slot2(day);
    expect(reviews()).toHaveLength(0);
    // The salary lands on 4 Dec (29 Nov + 5): it starts the new cycle that day.
    await salary("2026-12-04");
    await slot2("2026-12-04", "50");
    expect(reviews()).toHaveLength(1);
    expect(reviews()[0]).toContain("29 Oct – 3 Dec");
    for (const day of ["2026-12-05", "2026-12-06", "2026-12-10"]) { await slot2(day); await slot2(day, "50"); }
    expect(reviews()).toHaveLength(1);
  });

  it("with no salary at all, the review goes out once the window has passed", async () => {
    await txn("2026-11-10", 5_000_00, "AMAZON");
    await slot2("2026-12-04");
    expect(reviews()).toHaveLength(0);
    await slot2("2026-12-05");
    expect(reviews()).toHaveLength(1);
    expect(reviews()[0]).toContain("29 Oct – 28 Nov");
    await slot2("2026-12-05", "50");
    await slot2("2026-12-06");
    expect(reviews()).toHaveLength(1);
  });
});
