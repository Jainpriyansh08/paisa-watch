import { beforeEach, describe, expect, it } from "vitest";
import { handle, cron, type AppDeps, type Env } from "../src/app";
import { hmacHex } from "../src/auth";
import { saveSetting } from "../src/config";
import type { Db } from "../src/db";
import { outflowBetween } from "../src/budget";
import * as F from "./helpers";

const SECRETS: Env = {
  TELEGRAM_BOT_TOKEN: "123:fake-token",
  TELEGRAM_CHAT_ID: "999",
  TELEGRAM_WEBHOOK_SECRET: "tg-secret-0123456789abcdef",
  SMS_INGEST_TOKEN: "sms-token-0123456789abcdef",
  GMAIL_HMAC_SECRET: "gmail-hmac-0123456789abcdef",
  API_TOKEN: "api-token-0123456789abcdef",
};

interface Sent { text: string; silent: boolean }
let db: Db; let sent: Sent[]; let failTelegram: boolean; let now: Date; let d: AppDeps;

beforeEach(async () => {
  db = F.makeDb(); sent = []; failTelegram = false; now = new Date("2026-11-19T12:00:00Z"); // 17:30 IST
  const fetchFn = (async (_url: string, init: RequestInit) => {
    if (failTelegram) return new Response("Bad Gateway", { status: 502 });
    const b = JSON.parse(String(init.body));
    sent.push({ text: b.text, silent: b.disable_notification });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  d = { db, env: SECRETS, fetchFn, now: () => now, newId: F.seqId };
  const t = F.testConfig();
  for (const k of ["ownNames", "employerPatterns", "rentPatterns"] as const) await saveSetting(db, k, t[k]);
});

const sms = (text: string, sender = "VM-SBIUPI", token = SECRETS.SMS_INGEST_TOKEN, receivedAt?: string) =>
  handle(new Request("https://pw.test/v1/ingest/sms", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ text, sender, received_at: receivedAt }) }), d);

let gmailN = 0;
async function gmail(body: string, opts: { id?: string; live?: boolean; subject?: string; from?: string; sig?: string } = {}) {
  const payload = JSON.stringify({ live: opts.live ?? true, messages: [{ id: opts.id ?? `gm-${++gmailN}`, from: opts.from ?? "noreply@idfcfirstbank.com",
    subject: opts.subject ?? "Debit Alert: Your IDFC FIRST Bank Credit Card", body, receivedAt: now.toISOString() }] });
  const ts = String(Math.floor(now.getTime() / 1000));
  const sig = opts.sig ?? (await hmacHex(SECRETS.GMAIL_HMAC_SECRET!, `${ts}.${payload}`));
  return handle(new Request("https://pw.test/v1/ingest/gmail", { method: "POST", headers: { "x-pw-timestamp": ts, "x-pw-signature": sig }, body: payload }), d);
}
const tg = (text: string, chatId = 999, secret = SECRETS.TELEGRAM_WEBHOOK_SECRET!) =>
  handle(new Request("https://pw.test/v1/telegram", { method: "POST", headers: { "x-telegram-bot-api-secret-token": secret },
    body: JSON.stringify({ message: { chat: { id: chatId }, text } }) }), d);

const txns = () => db.all<{ kind: string; amount_paise: number; category: string; bucket: string; status: string; merchant: string | null; txn_time: string | null }>(
  "SELECT kind, amount_paise, category, bucket, status, merchant, txn_time FROM transactions ORDER BY first_seen_at");
const cycleSpend = () => outflowBetween(db, "2026-10-29", "2026-11-28");

describe("security", () => {
  it("rejects SMS without the right token", async () => {
    expect((await sms(F.sbiDebit("20.0", "X", "512345678901"), "SBI", "wrong")).status).toBe(401);
    expect(await txns()).toHaveLength(0);
  });
  it("rejects Gmail payloads with a bad signature", async () => {
    expect((await gmail(F.idfcSpend("10.00", "X"), { sig: "00" })).status).toBe(401);
  });
  it("rejects Telegram updates without the webhook secret, ignores strangers", async () => {
    expect((await tg("/month", 999, "nope")).status).toBe(401);
    await tg("/month", 12345);
    expect(sent).toHaveLength(0);
  });
  it("refuses to run with a weak/missing token", async () => {
    d.env = { ...SECRETS, SMS_INGEST_TOKEN: "short" };
    expect((await sms(F.sbiDebit("20.0", "X", "512345678901"), "SBI", "short")).status).toBe(401);
  });
  it("OTP SMS is not stored", async () => {
    await sms("123456 is your OTP for Rs 500 at MOCK. -SBI");
    const r = await db.first<{ body: string | null; status: string }>("SELECT body, status FROM raw_events");
    expect(r).toEqual({ body: null, status: "ignored" });
  });
});

describe("Phase 1 scenarios", () => {
  it("1: card purchase → one txn, categorised, quiet alert with budget context", async () => {
    await gmail(F.idfcSpend("525.00", "TATA STARBUCKS PRIVA"));
    expect(await txns()).toMatchObject([{ kind: "expense", amount_paise: 52500, category: "Coffee", txn_time: null }]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.silent).toBe(true);
    expect(sent[0]!.text).toContain("₹525 · TATA STARBUCKS PRIVA (Coffee)");
    expect(sent[0]!.text).toContain("Safe to spend");
  });

  it("2 + 13: UPI payment; same SMS delivered twice → one txn, one alert", async () => {
    const t = F.sbiDebit("20.0", "CHAI POINT", "512345678901");
    expect(await (await sms(t)).json()).toMatchObject({ status: "created" });
    expect(await (await sms(t)).json()).toMatchObject({ status: "duplicate_event" });
    expect(await txns()).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it("12: same UPI txn reported by two differently-worded SMS → linked by reference", async () => {
    await sms(F.sbiDebit("350", "MOCK STORE", "512345678902"));
    expect(await (await sms(F.sbiDebitOld("350", "MOCK STORE", "512345678902"), "AD-SBIINB")).json()).toMatchObject({ status: "linked" });
    expect(await txns()).toHaveLength(1);
    expect(await cycleSpend()).toBe(35000);
    expect(sent).toHaveLength(1);
  });

  it("14: duplicate Gmail processing → no new rows", async () => {
    await gmail(F.idfcSpend("100.00", "MOCK"), { id: "same" });
    await gmail(F.idfcSpend("100.00", "MOCK"), { id: "same" });
    expect(await txns()).toHaveLength(1);
  });

  it("11: two legitimate same-amount purchases at the same merchant on the same day both count", async () => {
    await gmail(F.idfcSpend("20.00", "ISMAIL M"));
    await gmail(F.idfcSpend("20.00", "ISMAIL M"));
    expect(await txns()).toHaveLength(2);
    expect(await cycleSpend()).toBe(4000);
  });

  it("3: salary credit is income, not spend; email + SMS for it link by reference", async () => {
    now = new Date("2026-11-29T03:00:00Z");
    await gmail(F.idfcSavingsCredit("300000.00", "NEFTREF00001"), { from: "transaction.alerts@idfcfirstbank.com", subject: "Transaction alert" });
    await sms(`Your A/C XXXXXXX0002 is credited with INR 3,00,000.00 on 29/11/26 NEFT Ref NEFTREF00001 from ACME. - IDFC FIRST Bank`, "JD-IDFCFB");
    const t = await txns();
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ kind: "income", category: "Salary", bucket: "income" });
    expect(sent[0]!.text).toContain("received");
  });

  it("4 + 5: rent and EMI from savings count toward cash outflow", async () => {
    await sms(F.idfcSavingsSms("debited", "40,000.00", "to LANDLORD SHARMA IMPS Ref No 612345678911"), "IDFCFB");
    await sms(F.idfcSavingsSms("debited", "12,000.00", "NACH FIBE EMI Ref No 612345678912"), "IDFCFB");
    now = new Date("2026-12-01T12:00:00Z");
    const t = await txns();
    expect(t.map((x) => x.kind)).toEqual(["expense", "debt_payment"]);
    expect(t[1]!.category).toBe("Loan EMI");
  });

  it("6: card bill payment never counts as spending (card purchase already did)", async () => {
    await gmail(F.idfcSpend("1,000.00", "AMAZON"));
    await gmail(F.idfcPayment("1,000.00", "19 Nov 2026"), { subject: "Payment received" });
    await sms(`Dear UPI user A/C X0003 debited by 1000.00 on date 19Nov26 trf to IDFC FIRST BANK CREDIT CARD Refno 512345678913. -SBI`);
    const kinds = (await txns()).map((x) => x.kind);
    expect(kinds).toEqual(["expense", "card_settlement", "card_settlement"]);
    expect(await cycleSpend()).toBe(100000);
  });

  it("7: transfer between own accounts is neither spend nor income", async () => {
    await sms(F.sbiDebit("20000", "TEST USER", "512345678914"));
    expect((await txns())[0]).toMatchObject({ kind: "transfer" });
    expect(await cycleSpend()).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it("8: refund reduces net spend", async () => {
    await gmail(F.idfcSpend("2,000.00", "MYNTRA", "17 NOV 2026"));
    await gmail(F.idfcRefund("2,000.00", "18-11-2026"), { subject: "Transaction reversal!" });
    expect(await cycleSpend()).toBe(0);
  });

  it("9 + 10: failed UPI ignored; reversal of a recorded debit nets to zero", async () => {
    await sms("Dear UPI user, your transaction of Rs.20 from A/C X0003 has failed. Ref 512345678915 -SBI");
    await sms(F.sbiDebit("20", "MOCK", "512345678916"));
    await sms("Dear SBI UPI User, ur A/cX0003 credited by Rs20 on 19Nov26 reversal of failed txn (Ref no 512345678917) -SBI");
    expect(await cycleSpend()).toBe(0);
    expect((await txns()).map((x) => x.kind)).toEqual(["expense", "reversal"]);
  });

  it("18 + 19: unfamiliar merchant → Uncategorised + review item", async () => {
    await gmail(F.idfcSpend("511.00", "ICICI"));
    expect((await txns())[0]).toMatchObject({ category: "Uncategorised" });
    await tg("/review");
    expect(sent.at(-1)!.text).toContain("What was this?");
  });

  it("30: investment purchase reduces cash but is not consumption", async () => {
    await sms(F.sbiDebit("5000", "ZERODHA BROKING", "512345678918"));
    expect((await txns())[0]).toMatchObject({ kind: "investment", bucket: "savings" });
    expect(await cycleSpend()).toBe(0);
  });

  it("23 + 24: crossing the limit is loud; every purchase after it is loud", async () => {
    await saveSetting(db, "cycleLimitPaise", 1_000_00);
    await gmail(F.idfcSpend("400.00", "SWIGGY"));
    expect(sent.at(-1)!.silent).toBe(true);
    await gmail(F.idfcSpend("200.00", "SWIGGY"));               // 600/1000 → crosses 50%
    expect(sent.at(-1)).toMatchObject({ silent: false });
    expect(sent.at(-1)!.text).toContain("50% of plan");
    await gmail(F.idfcSpend("500.00", "ZOMATO"));               // 1100/1000 → over
    expect(sent.at(-1)!.silent).toBe(false);
    expect(sent.at(-1)!.text).toContain("₹100 over your plan");
    await gmail(F.idfcSpend("20.00", "ISMAIL M"));              // still over: every payment loud
    expect(sent.at(-1)).toMatchObject({ silent: false });
    expect(sent.at(-1)!.text).toContain("₹120 over your plan");
  });

  it("25: historical backfill never sends live alerts", async () => {
    await gmail(F.idfcSpend("999.00", "AMAZON"), { live: false });
    expect(await txns()).toHaveLength(1);
    expect(sent).toHaveLength(0);
  });

  it("27: SMS arriving days late is recorded but not pinged as live", async () => {
    await sms(F.sbiDebit("75", "MOCK", "512345678919", "12Nov26"));
    expect(await txns()).toHaveLength(1);
    expect(sent).toHaveLength(0);
  });

  it("21: transaction in the previous cycle is recorded, not counted in this cycle, not pinged", async () => {
    now = new Date("2026-11-29T05:00:00Z"); // new cycle started 29 Nov
    await gmail(F.idfcSpend("300.00", "AMAZON", "28 NOV 2026"));
    expect(await outflowBetween(db, "2026-11-29", "2026-12-28")).toBe(0);
    expect(await cycleSpend()).toBe(30000);
    expect(sent).toHaveLength(0);
  });

  it("26: notification failure is recorded and retried by cron, never duplicated", async () => {
    failTelegram = true;
    await gmail(F.idfcSpend("150.00", "SWIGGY"));
    expect(await db.first("SELECT status, attempts FROM notification_events")).toEqual({ status: "failed", attempts: 1 });
    failTelegram = false;
    await cron(d, "*/10 * * * *");
    await cron(d, "*/10 * * * *");
    expect(sent).toHaveLength(1);
    expect(await db.first("SELECT status FROM notification_events")).toEqual({ status: "sent" });
  });
});

describe("observability", () => {
  it("flags a silent Gmail poller once per day", async () => {
    await gmail(F.idfcSpend("10.00", "MOCK"), { live: false });
    now = new Date(now.getTime() + 70 * 60_000); // :10 → the staleness slot
    await cron(d, "*/10 * * * *");
    await cron(d, "*/10 * * * *");
    const warnings = sent.filter((s) => s.text.includes("Gmail sync hasn't checked in"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.silent).toBe(false);
  });
  it("/status distinguishes never-seen sources", async () => {
    await tg("/status");
    expect(sent.at(-1)!.text).toMatch(/⚪ sms: last contact never/);
  });
  it("export requires the API token and returns the ledger", async () => {
    await gmail(F.idfcSpend("10.00", "MOCK"));
    expect((await handle(new Request("https://pw.test/v1/export"), d)).status).toBe(401);
    const r = await handle(new Request("https://pw.test/v1/export", { headers: { authorization: `Bearer ${SECRETS.API_TOKEN}` } }), d);
    expect(((await r.json()) as { transactions: unknown[] }).transactions).toHaveLength(1);
  });
  it("daily digest is sent once", async () => {
    await gmail(F.idfcSpend("10.00", "MOCK"));
    await cron(d, "30 16 * * *");
    await cron(d, "30 16 * * *");
    expect(sent.filter((s) => s.text.startsWith("🌙"))).toHaveLength(1);
  });
});
