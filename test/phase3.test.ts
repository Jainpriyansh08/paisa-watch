import { beforeEach, describe, expect, it } from "vitest";
import { cron, handle, type AppDeps, type Env } from "../src/app";
import { hmacHex } from "../src/auth";
import { cycleSummary } from "../src/budget";
import { loadConfig, saveSetting } from "../src/config";
import { resolveCycle } from "../src/cycle";
import type { Db } from "../src/db";
import { detectRecurring } from "../src/obligations";
import { parseAmountInput } from "../src/reviews";
import * as F from "./helpers";

const SECRETS: Env = {
  TELEGRAM_BOT_TOKEN: "123:fake", TELEGRAM_CHAT_ID: "999", TELEGRAM_WEBHOOK_SECRET: "tg-secret-0123456789abcdef",
  SMS_INGEST_TOKEN: "sms-token-0123456789abcdef", GMAIL_HMAC_SECRET: "gmail-hmac-0123456789abcdef", API_TOKEN: "api-token-0123456789abcdef",
};

let inner: Db, d: AppDeps, now: Date, sends: Array<{ method: string; text: string; silent: boolean; buttons: string[] }>, used: number, peaks: Array<[string, number]>;

beforeEach(async () => {
  inner = F.makeDb(); sends = []; peaks = []; used = 0; now = new Date("2026-11-20T12:00:00Z");
  const db: Db = {
    run: (s, ...p) => { used++; return inner.run(s, ...p); },
    all: (s, ...p) => { used++; return inner.all(s, ...p); },
    first: (s, ...p) => { used++; return inner.first(s, ...p); },
    batch: (st) => { used += st.length; return inner.batch(st); },
  };
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const b = JSON.parse(String(init?.body ?? "{}"));
    const method = url.split("/").pop()!;
    if (method === "sendMessage" || method === "editMessageText") {
      sends.push({ method, text: String(b.text), silent: !!b.disable_notification,
        buttons: ((b.reply_markup?.inline_keyboard ?? []) as Array<Array<{ callback_data: string }>>).flat().map((x) => x.callback_data) });
    }
    return Response.json({ ok: true, result: {} });
  }) as unknown as typeof fetch;
  d = { db, env: SECRETS, fetchFn, now: () => now, newId: F.seqId };
  const t = F.testConfig();
  for (const k of ["ownNames", "rentPatterns"] as const) await saveSetting(inner, k, t[k]);
});

async function measure<T>(label: string, fn: () => Promise<T>): Promise<T> {
  used = 0;
  const r = await fn();
  peaks.push([label, used]);
  return r;
}
const post = (path: string, body: string, headers: Record<string, string>) => handle(new Request(`https://pw.test${path}`, { method: "POST", headers, body }), d);
const sms = (t: string, sender = "VM-SBIUPI") => post("/v1/ingest/sms", JSON.stringify({ text: t, sender, received_at: now.toISOString() }), { authorization: `Bearer ${SECRETS.SMS_INGEST_TOKEN}` });
let gid = 0;
async function gmail(body: string, subject = "Debit Alert") {
  const payload = JSON.stringify({ live: true, messages: [{ id: `g${++gid}`, from: "noreply@idfcfirstbank.com", subject, body, receivedAt: now.toISOString() }] });
  const ts = String(Math.floor(now.getTime() / 1000));
  return post("/v1/ingest/gmail", payload, { "x-pw-timestamp": ts, "x-pw-signature": await hmacHex(SECRETS.GMAIL_HMAC_SECRET!, `${ts}.${payload}`) });
}
const tg = (u: unknown) => post("/v1/telegram", JSON.stringify(u), { "x-telegram-bot-api-secret-token": SECRETS.TELEGRAM_WEBHOOK_SECRET! });
const cmd = (text: string) => tg({ message: { chat: { id: 999 }, text } });
let qn = 0;
const tap = (data: string) => tg({ callback_query: { id: `q${++qn}`, data, from: { id: 999 }, message: { message_id: qn, chat: { id: 999 }, text: "x" } } });
const last = () => sends.at(-1)!;
const summary = async (today = "2026-11-20") => cycleSummary(inner, await loadConfig(inner), today);
/** Insert a ledger row directly (history for detection/review tests). */
async function txn(date: string, paise: number, merchant: string, over: { kind?: string; category?: string; bucket?: string; direction?: string; account?: string } = {}) {
  const id = F.seqId();
  await inner.run(`INSERT OR IGNORE INTO accounts (id, kind, institution, mask, created_at) VALUES (?, 'savings', 'SBI', '0003', ?)`, over.account ?? "sbi_sb_0003", now.toISOString());
  await inner.run(`INSERT INTO transactions (id, account_id, direction, amount_paise, txn_date, kind, merchant, merchant_raw, bucket, category, status, first_seen_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,'confirmed',?,?)`, id, over.account ?? "sbi_sb_0003", over.direction ?? "debit", paise, date, over.kind ?? "expense",
    merchant, merchant, over.bucket ?? "wants", over.category ?? "Shopping", now.toISOString(), now.toISOString());
  return id;
}

describe("amount input", () => {
  it("understands Indian shorthand", () => {
    expect(parseAmountInput("5000")).toBe(500000);
    expect(parseAmountInput("₹5,000")).toBe(500000);
    expect(parseAmountInput("5k")).toBe(500000);
    expect(parseAmountInput("1.5L")).toBe(150_000_00);
    expect(parseAmountInput("2 lakh")).toBe(200_000_00);
    expect(parseAmountInput("-5")).toBeNull();
    expect(parseAmountInput("abc")).toBeNull();
  });
});

describe("salary-driven cycle", () => {
  const cfg = { salaryDay: 29, shortMonthRule: "last_day" as const, salaryWindowDays: 5 };
  it("no salary recorded → expected 29th–28th", async () => {
    expect(await resolveCycle(inner, cfg, "2026-11-27")).toMatchObject({ start: "2026-10-29", end: "2026-11-28", startSource: "expected" });
  });
  it("salary early on the 26th starts the new cycle that day", async () => {
    await txn("2026-11-26", 300_000_00, "ACME", { kind: "income", direction: "credit", category: "Salary", bucket: "income" });
    expect(await resolveCycle(inner, cfg, "2026-11-25")).toMatchObject({ start: "2026-10-29", end: "2026-11-25" });
    expect(await resolveCycle(inner, cfg, "2026-11-27")).toMatchObject({ start: "2026-11-26", end: "2026-12-28", startSource: "salary" });
  });
  it("salary late on the 2nd keeps the old cycle open until it lands", async () => {
    await txn("2026-12-02", 300_000_00, "ACME", { kind: "income", direction: "credit", category: "Salary", bucket: "income" });
    expect(await resolveCycle(inner, cfg, "2026-11-30")).toMatchObject({ start: "2026-10-29", end: "2026-12-01" });
    expect(await resolveCycle(inner, cfg, "2026-12-02")).toMatchObject({ start: "2026-12-02", startSource: "salary" });
  });
  it("a large savings credit is recognised as salary without configuring the employer", async () => {
    now = new Date("2026-11-29T03:00:00Z");
    await gmail(F.idfcSavingsCredit("2,95,000.00", "NEFTREF09999", "SOME EMPLOYER PVT LTD"), "Transaction alert");
    expect(await inner.first("SELECT category FROM transactions")).toEqual({ category: "Salary" });
  });
});

describe("Safe to Spend", () => {
  it("sets aside unpaid bills, and never subtracts a bill twice once it's paid", async () => {
    await cmd("/bill LANDLORD SHARMA 40000 1");
    await txn("2026-11-10", 20_000_00, "AMAZON");
    let s = await summary();
    expect(s.unpaidBillsPaise).toBe(40_000_00);
    expect(s.safeToSpendPaise).toBe(150_000_00 - 20_000_00 - 40_000_00);
    const before = s.safeToSpendPaise;

    await sms(F.idfcSavingsSms("debited", "40,000.00", "to LANDLORD SHARMA IMPS Ref No 612345678911", "20/11/26"), "JD-IDFCFB");
    s = await summary();
    expect(s.outflowPaise).toBe(60_000_00);
    expect(s.unpaidBillsPaise).toBe(0);
    expect(s.safeToSpendPaise).toBe(before); // paying a planned bill doesn't change Safe to Spend
    expect(s.bills[0]).toMatchObject({ paidPaise: 40_000_00 });
  });

  it("buffer is held back; daily allowance divides the rest", async () => {
    await cmd("/buffer 8000");
    const s = await summary("2026-11-20");
    expect(s.safeToSpendPaise).toBe(150_000_00 - 8_000_00);
    expect(s.dailyAllowancePaise).toBe(Math.floor((150_000_00 - 8_000_00) / 9 / 100) * 100);
  });

  it("each payment satisfies at most one bill", async () => {
    await cmd("/bill NETFLIX 649 5");
    await cmd("/bill NETFLIX 199 5");
    await txn("2026-11-05", 64900, "NETFLIX", { category: "Subscriptions", bucket: "fixed" });
    const s = await summary();
    expect(s.bills.filter((b) => b.paidTxnId)).toHaveLength(1);
    expect(s.unpaidBillsPaise).toBe(19900);
  });

  it("once bills can't be covered, every payment is loud even below the limit", async () => {
    await cmd("/limit 50000");
    await cmd("/bill LANDLORD SHARMA 40000 1");
    await gmail(F.idfcSpend("9,000.00", "AMAZON", "20 NOV 2026")); // safe: 50000-9000-40000 = 1000
    expect(last()).toMatchObject({ silent: true }); // 18% of plan, safe to spend still ₹1,000
    await gmail(F.idfcSpend("2,000.00", "SWIGGY", "20 NOV 2026")); // safe: -1000
    expect(last().silent).toBe(false);
    expect(last().text).toContain("Safe to spend is used up");
    await gmail(F.idfcSpend("20.00", "CHAI", "20 NOV 2026"));
    expect(last().silent).toBe(false);
  });
});

describe("category caps", () => {
  it("heads-up at 80%, then loud on every payment over a strict cap", async () => {
    await cmd("/cap Food delivery 1000");
    expect(last().text).toContain("Food delivery capped at ₹1,000");
    await gmail(F.idfcSpend("500.00", "SWIGGY", "20 NOV 2026"));
    expect(last()).toMatchObject({ silent: true });
    expect(last().text).toContain("Food delivery: ₹500 / ₹1,000");
    await gmail(F.idfcSpend("350.00", "ZOMATO", "20 NOV 2026")); // 850 ≥ 80%
    expect(last()).toMatchObject({ silent: false });
    await gmail(F.idfcSpend("300.00", "SWIGGY", "20 NOV 2026")); // 1150 over
    expect(last().silent).toBe(false);
    expect(last().text).toContain("₹150 over its cap");
    await gmail(F.idfcSpend("90.00", "SWIGGY", "20 NOV 2026"));
    expect(last().silent).toBe(false);
    await gmail(F.idfcSpend("90.00", "AMAZON", "20 NOV 2026")); // other category unaffected
    expect(last().silent).toBe(true);
    await cmd("/caps");
    expect(last().text).toContain("🔴 Food delivery: ₹1,240 / ₹1,000");
  });
});

describe("recurring bills", () => {
  it("detects monthly payments, ignores habits and irregular amounts", async () => {
    for (const m of ["09", "10", "11"]) await txn(`2026-${m}-05`, 64900, "NETFLIX", { category: "Subscriptions", bucket: "fixed" });
    for (const m of ["09", "10", "11"]) await txn(`2026-${m}-01`, 40_000_00, "LANDLORD SHARMA", { category: "Rent", bucket: "fixed" });
    for (let i = 1; i <= 60; i++) await txn(`2026-${i <= 30 ? "10" : "11"}-${String(((i - 1) % 28) + 1).padStart(2, "0")}`, 2000, "CHAI POINT", { category: "Coffee" });
    await txn("2026-09-12", 1_000_00, "AMAZON"); await txn("2026-10-12", 5_000_00, "AMAZON");
    const p = await detectRecurring(inner, "2026-11-20");
    expect(p.map((x) => x.name)).toEqual(["LANDLORD SHARMA", "NETFLIX"]);
    expect(p[0]).toMatchObject({ kind: "rent", amountPaise: 40_000_00, dueDay: 1 });
    expect(p[1]).toMatchObject({ kind: "subscription", dueDay: 5 });
  });

  it("proposes once a day via Telegram; Yes starts tracking; never re-proposed", async () => {
    for (const m of ["09", "10", "11"]) await txn(`2026-${m}-05`, 64900, "NETFLIX", { category: "Subscriptions", bucket: "fixed" });
    now = new Date("2026-11-20T12:20:00Z"); // :20 → bill-detection slot
    await measure("cron slot 2", () => cron(d, "*/10 * * * *")); // first run: review of the previous cycle
    now = new Date("2026-11-20T12:50:00Z");
    await measure("cron slot 2 again", () => cron(d, "*/10 * * * *")); // next run: bill detection
    const proposal = sends.find((s) => s.text.includes("NETFLIX looks like a monthly bill"))!;
    expect(proposal).toBeDefined();
    const yes = proposal.buttons.find((b) => b.startsWith("oby:"))!;
    await tap(yes);
    expect(await inner.first("SELECT status FROM obligations")).toEqual({ status: "active" });
    const count = sends.length;
    await cron(d, "*/10 * * * *");
    now = new Date("2026-11-21T12:20:00Z");
    await cron(d, "*/10 * * * *");
    expect(sends.slice(count).filter((s) => s.text.includes("looks like a monthly"))).toHaveLength(0);
  });

  it("/bills shows paid vs due", async () => {
    await cmd("/bill NETFLIX 649 5");
    await cmd("/bill LANDLORD SHARMA 40000 1");
    await txn("2026-11-05", 64900, "NETFLIX", { category: "Subscriptions", bucket: "fixed" });
    await measure("/bills", () => cmd("/bills"));
    expect(last().text).toMatch(/✅ NETFLIX: ₹649.*paid ₹649/);
    expect(last().text).toContain("⏳ LANDLORD SHARMA: ₹40,000");
    expect(last().text).toContain("Still due: ₹40,000");
  });
});

describe("/afford and the 24-hour pause", () => {
  it("fits / tight / doesn't fit, with cap impact", async () => {
    await cmd("/limit 30000");
    await cmd("/cap Shopping 5000");
    await measure("/afford", () => cmd("/afford 2000 Shopping"));
    expect(last().text).toContain("✅ Fits");
    expect(last().text).toContain("Shopping: ₹2,000 / ₹5,000 after this");
    await cmd("/afford 20k");
    expect(last().text).toContain("⚠️ Fits, but tight");
    await cmd("/afford 40000");
    expect(last().text).toContain("❌ Doesn't fit: you'd be ₹10,000 short");
  });

  it("offers a reminder for big buys and delivers it once, 24h later", async () => {
    await cmd("/afford 8000");
    const rem = last().buttons.find((b) => b.startsWith("rem:"))!;
    expect(rem).toBe("rem:800000");
    await tap(rem);
    await cron(d, "* * * * *");
    expect(sends.filter((s) => s.text.startsWith("⏰ Yesterday"))).toHaveLength(0);
    now = new Date(now.getTime() + 24 * 3600_000 + 60_000);
    await measure("cron minute (reminder)", () => cron(d, "* * * * *"));
    await cron(d, "* * * * *");
    const r = sends.filter((s) => s.text.startsWith("⏰ Yesterday"));
    expect(r).toHaveLength(1);
    expect(r[0]!.silent).toBe(false);
    expect(r[0]!.text).toContain("/afford 8000");
  });
});

describe("reviews and plan", () => {
  it("weekly review compares with last week and flags unusual buys", async () => {
    await txn("2026-11-10", 3_000_00, "SWIGGY", { category: "Food delivery" });
    await txn("2026-11-16", 2_000_00, "SWIGGY", { category: "Food delivery" });
    await txn("2026-11-17", 1_500_00, "SWIGGY", { category: "Food delivery" });
    await txn("2026-11-18", 12_999_00, "CROMA", { category: "Shopping" });
    for (let i = 0; i < 8; i++) await txn(`2026-11-0${(i % 8) + 1}`, 30000, "CHAI POINT", { category: "Coffee" });
    now = new Date("2026-11-22T15:30:00Z"); // Sunday
    await measure("weekly cron", () => cron(d, "30 15 * * SUN"));
    const t = last().text;
    expect(t).toContain("📊 Week 16 Nov – 22 Nov");
    expect(t).toContain("Spent ₹16,499");
    expect(t).toContain("Food delivery: ₹3,500");
    expect(t).toContain("Stood out:");
    expect(t).toContain("₹12,999 at CROMA");
    await cron(d, "30 15 * * SUN");
    expect(sends.filter((s) => s.text.startsWith("📊"))).toHaveLength(1);
  });

  it("cycle review is sent once when the salary starts a new cycle, with three ranked actions", async () => {
    await txn("2026-10-29", 300_000_00, "ACME", { kind: "income", direction: "credit", category: "Salary", bucket: "income" });
    for (let i = 0; i < 20; i++) await txn(`2026-11-${String((i % 27) + 1).padStart(2, "0")}`, 600_00, "SWIGGY", { category: "Food delivery" });
    for (let i = 0; i < 20; i++) await txn(`2026-11-${String((i % 27) + 1).padStart(2, "0")}`, 150_00, "INSTAMART", { category: "Groceries", bucket: "needs" });
    await txn("2026-11-05", 649_00, "NETFLIX", { category: "Subscriptions", bucket: "fixed" });
    await txn("2026-11-06", 1_499_00, "SPOTIFY", { category: "Subscriptions", bucket: "fixed" });
    await txn("2026-11-27", 300_000_00, "ACME", { kind: "income", direction: "credit", category: "Salary", bucket: "income" });
    now = new Date("2026-11-27T06:50:00Z"); // :50 → slot 2
    await measure("cron slot 2 (cycle review)", () => cron(d, "*/10 * * * *"));
    const t = last().text;
    expect(t).toContain("🧾 Salary cycle 29 Oct – 26 Nov");
    expect(t).toContain("Income ₹3,00,000 · spent ₹17,148");
    expect(t).toContain("Three things for next cycle:");
    expect(t).toContain("kept ₹2,82,852 (94%)");
    expect(t).toMatch(/1\. Food delivery was your biggest want: ₹12,000 over 20 payments \(avg ₹600\)\. A cap of ₹9,000 saves ~₹3,000/);
    expect(t).toMatch(/2\. 20 small payments under ₹300 added up to ₹3,000/);
    expect(t).toMatch(/3\. Subscriptions cost ₹2,148 \(NETFLIX, SPOTIFY\)/);
    expect(t).toMatch(/Food delivery was your biggest want: ₹12,000 over 20 payments/);
    await cron(d, "*/10 * * * *");
    expect(sends.filter((s) => s.text.startsWith("🧾"))).toHaveLength(1);
  });

  it("overspending cycles lead with pay-yourself-first and the overshoot", async () => {
    await txn("2026-10-29", 300_000_00, "ACME", { kind: "income", direction: "credit", category: "Salary", bucket: "income" });
    await txn("2026-11-03", 120_000_00, "CROMA", { category: "Shopping" });
    await txn("2026-11-15", 60_000_00, "MAKEMYTRIP", { category: "Travel" });
    await txn("2026-11-28", 300_000_00, "ACME", { kind: "income", direction: "credit", category: "Salary", bucket: "income" });
    now = new Date("2026-11-28T06:20:00Z");
    await cron(d, "*/10 * * * *");
    const t = last().text;
    expect(t).toContain("over by ₹30,000 🔴");
    expect(t).toMatch(/1\. Shopping was your biggest want: ₹1,20,000/);
    expect(t).toMatch(/On salary day, move ₹1,50,000 to a separate savings account first/);
    expect(t).toMatch(/You finished ₹30,000 over plan/);
  });

  it("/plan splits the salary into bills, everyday target and pay-yourself-first", async () => {
    await txn("2026-10-29", 300_000_00, "ACME", { kind: "income", direction: "credit", category: "Salary", bucket: "income" });
    await txn("2026-11-10", 60_000_00, "AMAZON");
    await cmd("/bill LANDLORD SHARMA 40000 1");
    now = new Date("2026-11-30T06:00:00Z");
    await measure("/plan", () => cmd("/plan"));
    const t = last().text;
    expect(t).toContain("Bills you track: ₹40,000");
    expect(t).toContain("Everyday spending target: ₹60,000 (last cycle you spent ₹60,000)");
    expect(t).toContain("Pay yourself first: ₹2,00,000");
    expect(t).toContain("not investment advice");
  });
});

describe("SMS staleness", () => {
  it("warns once when bank SMS stop for much longer than your normal rhythm", async () => {
    for (let i = 0; i < 14; i++) {
      now = new Date(Date.UTC(2026, 10, 17, 4 + i, 0, 0));
      await sms(F.sbiDebit(`${10 + i}`, "SHOP", `5123456780${String(i).padStart(2, "0")}`, "17Nov26"));
    }
    now = new Date("2026-11-18T10:10:00Z"); // a day later: normal
    await cron(d, "*/10 * * * *");
    expect(sends.filter((s) => s.text.includes("No bank SMS"))).toHaveLength(0);
    now = new Date("2026-11-20T10:10:00Z"); // >48h and >4× typical gap
    await measure("cron slot 1", () => cron(d, "*/10 * * * *"));
    await cron(d, "*/10 * * * *");
    const w = sends.filter((s) => s.text.includes("No bank SMS"));
    expect(w).toHaveLength(1);
    expect(w[0]!.silent).toBe(false);
  });
});

describe("query budget for Phase 3 paths", () => {
  it("new commands stay under the Free plan's 50 queries", async () => {
    await cmd("/bill LANDLORD SHARMA 40000 1");
    await cmd("/cap Food delivery 5000");
    for (let i = 0; i < 5; i++) await txn(`2026-11-1${i}`, 500_00, "SWIGGY", { category: "Food delivery" });
    for (const c of ["/left", "/today", "/week", "/cycle", "/plan", "/caps", "/bills", "/afford 9000 Food delivery", "/limit 140000"]) await measure(c, () => cmd(c));
    await measure("alert with caps+bills", () => gmail(F.idfcSpend("450.00", "SWIGGY", "20 NOV 2026")));
    for (const t of ["2026-11-20T12:00:00Z", "2026-11-20T12:10:00Z", "2026-11-20T12:20:00Z"]) {
      now = new Date(t);
      await measure(`*/10 at ${t}`, () => cron(d, "*/10 * * * *"));
    }
    expect(peaks.filter(([, n]) => n > 50), JSON.stringify(peaks)).toEqual([]);
  });
});
