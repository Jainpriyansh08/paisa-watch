import { beforeEach, describe, expect, it } from "vitest";
import { answerQuestion, parseQuestion, periodRange } from "../src/ask";
import { loadConfig, saveSetting } from "../src/config";
import type { Db } from "../src/db";
import * as F from "./helpers";

describe("question parsing", () => {
  const cases: Array<[string, unknown]> = [
    ["How much did I spend on Swiggy this month?", { kind: "spent_on", subject: "swiggy", period: "month" }],
    ["how much have i spent this week", { kind: "spent_on", subject: null, period: "week" }],
    ["spent on food delivery last cycle", { kind: "spent_on", subject: "food delivery", period: "last_cycle" }],
    ["How much did I spend at Starbucks in October?", { kind: "spent_on", subject: "starbucks", period: { month: 10 } }],
    ["what did i spend today", { kind: "spent_on", subject: null, period: "today" }],
    ["How much have I spent since my last salary?", { kind: "spent_on", subject: null, period: "cycle" }],
    ["Can I afford a ₹5,000 purchase?", { kind: "afford", amountPaise: 500000, subject: null }],
    ["can i afford 3k on shopping", { kind: "afford", amountPaise: 300000, subject: "shopping" }],
    ["Show all transactions above ₹3,000", { kind: "above", amountPaise: 300000, period: "cycle" }],
    ["payments over 2000 last month", { kind: "above", amountPaise: 200000, period: "last_month" }],
    ["What subscriptions are active?", { kind: "subscriptions" }],
    ["How much can I spend daily until salary?", { kind: "daily" }],
    ["how much can i spend per day", { kind: "daily" }],
    ["Where did I overspend this week?", { kind: "overspend", period: "week" }],
    ["How much did I save last cycle?", { kind: "saved", period: "last_cycle" }],
    ["How much did I spend on my credit card?", { kind: "card", period: "cycle" }],
    ["Why is this transaction categorised as Shopping?", { kind: "unknown" }],
    ["Why is Starbucks categorised as Coffee?", { kind: "why", subject: "starbucks" }],
    ["hello there", { kind: "unknown" }],
  ];
  for (const [q, want] of cases) it(q, () => expect(parseQuestion(q)).toEqual(want));
});

describe("answers come straight from the ledger", () => {
  let db: Db;
  const today = "2026-11-20";
  beforeEach(async () => {
    db = F.makeDb();
    await saveSetting(db, "ownNames", ["TEST USER"]);
    const add = async (id: string, acct: string, akind: string, dir: string, paise: number, date: string, kind: string, merchant: string, category: string, bucket: string, source = "seed_rule") => {
      await db.run("INSERT OR IGNORE INTO accounts (id, kind, institution, mask, created_at) VALUES (?,?,?,?,?)", acct, akind, "SBI", acct.slice(-4), today);
      await db.run(`INSERT INTO transactions (id, account_id, direction, amount_paise, txn_date, kind, merchant, merchant_raw, bucket, category, category_source, status, first_seen_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'confirmed',?,?)`, id, acct, dir, paise, date, kind, merchant, merchant, bucket, category, source, today, today);
    };
    await add("s0", "sbi_sb_0003", "savings", "credit", 300_000_00, "2026-10-29", "income", "ACME", "Salary", "income", "config");
    await add("a1", "idfc_cc_0001", "credit_card", "debit", 600_00, "2026-11-03", "expense", "SWIGGY", "Food delivery", "wants");
    await add("a2", "idfc_cc_0001", "credit_card", "debit", 450_00, "2026-11-18", "expense", "SWIGGY", "Food delivery", "wants");
    await add("a3", "idfc_cc_0001", "credit_card", "credit", 100_00, "2026-11-19", "refund", "SWIGGY", "Food delivery", "wants");
    await add("a4", "sbi_sb_0003", "savings", "debit", 525_00, "2026-11-19", "expense", "TATA STARBUCKS", "Coffee", "wants");
    await add("a5", "sbi_sb_0003", "savings", "debit", 12_999_00, "2026-11-10", "expense", "CROMA", "Shopping", "wants");
    await add("a6", "idfc_cc_0001", "credit_card", "debit", 649_00, "2026-11-05", "expense", "NETFLIX", "Subscriptions", "fixed");
    await add("a7", "sbi_sb_0003", "savings", "debit", 20_000_00, "2026-11-12", "investment", "ZERODHA", "Investments", "savings", "kind_default");
    await add("o1", "idfc_cc_0001", "credit_card", "debit", 2_000_00, "2026-10-15", "expense", "SWIGGY", "Food delivery", "wants");
  });
  const ask = async (q: string) => answerQuestion(db, await loadConfig(db), today, q);

  it("spent on a merchant in a period, net of refunds", async () => {
    expect(await ask("How much did I spend on Swiggy this month?")).toBe("₹950 spent on swiggy this month (2 payments, net of refunds).\nMatched: SWIGGY");
    expect(await ask("how much on swiggy in october")).toContain("₹2,000 spent on swiggy October 2026");
  });
  it("matches categories as well as merchants", async () => {
    expect(await ask("spent on food delivery this cycle")).toMatch(/^₹950 spent on food delivery this cycle/);
  });
  it("unknown merchant says so instead of ₹0 guessing", async () => {
    expect(await ask("how much did I spend on zomato this month")).toBe("No spending matching “zomato” this month.");
  });
  it("payments above an amount", async () => {
    const a = await ask("show payments above 500");
    expect(a).toContain("• 10/11 ₹12,999 CROMA (Shopping)");
    expect(a).toContain("₹649 NETFLIX");
    expect(a).not.toContain("ZERODHA"); // investments aren't spending
  });
  it("subscriptions found in the ledger suggest /bill", async () => {
    expect(await ask("what subscriptions do I have")).toContain("NETFLIX: ₹649, last 2026-11-05 (not tracked — /bill NETFLIX 649)");
  });
  it("savings: income minus spending, investments shown separately", async () => {
    expect(await ask("how much did I save this cycle")).toMatch(/income ₹3,00,000, spent ₹15,123 → kept ₹2,84,877 \(95%\), of which ₹20,000 invested/);
  });
  it("credit card spending is per card and explains bill payments aren't double counted", async () => {
    const a = await ask("how much did I spend on my credit card");
    expect(a).toContain("Credit cards this cycle (since 29 oct): ₹1,599");
    expect(a).toContain("paying the bill later isn't counted again");
  });
  it("why a category was chosen", async () => {
    expect(await ask("why is starbucks categorised as coffee?")).toMatch(/TATA STARBUCKS \(₹525 on 2026-11-19\) is Coffee because a built-in rule matches the payee name/);
  });
  it("afford, daily and overspend reuse the budget engine", async () => {
    expect(await ask("can I afford 5000?")).toContain("✅ Fits");
    expect(await ask("how much can I spend per day until salary")).toMatch(/^~₹\d[\d,]* a day for 9 day\(s\)/);
    await db.run("INSERT INTO category_budgets VALUES ('Shopping', 1000000, 1, ?)", today);
    expect(await ask("where did I overspend?")).toContain("• Shopping: ₹12,999 / ₹10,000 (+₹2,999)");
  });
  it("unrecognised questions get examples, never a made-up number", async () => {
    const a = await ask("what's the weather");
    expect(a).toContain("I didn't understand that.");
    expect(a).not.toMatch(/₹\d/);
  });
  it("period ranges", async () => {
    const cfg = await loadConfig(db);
    expect(await periodRange(db, cfg, "2026-11-20", "week")).toMatchObject({ start: "2026-11-16", end: "2026-11-20" });
    expect(await periodRange(db, cfg, "2026-11-20", "last_week")).toMatchObject({ start: "2026-11-09", end: "2026-11-15" });
    expect(await periodRange(db, cfg, "2026-01-10", "last_month")).toMatchObject({ start: "2025-12-01", end: "2025-12-31" });
    expect(await periodRange(db, cfg, "2026-01-10", { month: 12 })).toMatchObject({ start: "2025-12-01", end: "2025-12-31" });
  });
});

describe("plain-English afford through the bot", () => {
  it("offers the same 24-hour reminder button as /afford", async () => {
    const { handle } = await import("../src/app");
    const db = F.makeDb();
    const sent: Array<{ text: string; kb: string[] }> = [];
    const fetchFn = (async (_u: string, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body ?? "{}"));
      if (b.text) sent.push({ text: b.text, kb: (b.reply_markup?.inline_keyboard ?? []).flat().map((x: { callback_data: string }) => x.callback_data) });
      return Response.json({ ok: true, result: {} });
    }) as unknown as typeof fetch;
    const env = { TELEGRAM_BOT_TOKEN: "1:x", TELEGRAM_CHAT_ID: "9", TELEGRAM_WEBHOOK_SECRET: "tg-secret-0123456789abcdef" };
    await handle(new Request("https://x/v1/telegram", { method: "POST", headers: { "x-telegram-bot-api-secret-token": env.TELEGRAM_WEBHOOK_SECRET },
      body: JSON.stringify({ message: { chat: { id: 9 }, text: "can I afford 8000?" } }) }), { db, env, fetchFn, now: () => new Date("2026-11-20T12:00:00Z"), newId: F.seqId });
    expect(sent.at(-1)!.text).toContain("₹8,000?");
    expect(sent.at(-1)!.kb).toContain("rem:800000");
  });
});
