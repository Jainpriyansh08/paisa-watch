import { beforeEach, describe, expect, it } from "vitest";
import { handle, type AppDeps, type Env } from "../src/app";
import { hmacHex } from "../src/auth";
import { outflowBetween } from "../src/budget";
import { saveSetting } from "../src/config";
import type { Db } from "../src/db";
import * as F from "./helpers";
import { SBI_CSV } from "./helpers";

const SECRETS: Env = {
  TELEGRAM_BOT_TOKEN: "123:fake-token", TELEGRAM_CHAT_ID: "999", TELEGRAM_WEBHOOK_SECRET: "tg-secret-0123456789abcdef",
  SMS_INGEST_TOKEN: "sms-token-0123456789abcdef", GMAIL_HMAC_SECRET: "gmail-hmac-0123456789abcdef", API_TOKEN: "api-token-0123456789abcdef",
};

interface Call { method: string; body: Record<string, unknown> }
let db: Db, calls: Call[], files: Map<string, string>, now: Date, d: AppDeps;

beforeEach(async () => {
  db = F.makeDb(); calls = []; files = new Map(); now = new Date("2026-11-20T12:00:00Z");
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const fileDl = /\/file\/bot[^/]+\/(.+)$/.exec(url);
    if (fileDl) return new Response(files.get(fileDl[1]!) ?? "", { status: files.has(fileDl[1]!) ? 200 : 404 });
    const method = url.split("/").pop()!;
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push({ method, body });
    if (method === "getFile") return Response.json({ ok: true, result: { file_path: body.file_id, file_size: (files.get(body.file_id) ?? "").length } });
    return Response.json({ ok: true, result: {} });
  }) as unknown as typeof fetch;
  d = { db, env: SECRETS, fetchFn, now: () => now, newId: F.seqId };
  const t = F.testConfig();
  for (const k of ["ownNames", "employerPatterns", "rentPatterns"] as const) await saveSetting(db, k, t[k]);
});

const post = (path: string, body: string, headers: Record<string, string>) => handle(new Request(`https://pw.test${path}`, { method: "POST", headers, body }), d);
const sms = (text: string, sender = "VM-SBIUPI") =>
  post("/v1/ingest/sms", JSON.stringify({ text, sender }), { authorization: `Bearer ${SECRETS.SMS_INGEST_TOKEN}`, "content-type": "application/json" });
let gn = 0;
async function gmail(body: string, subject = "Debit Alert") {
  const payload = JSON.stringify({ live: true, messages: [{ id: `g${++gn}`, from: "noreply@idfcfirstbank.com", subject, body, receivedAt: now.toISOString() }] });
  const ts = String(Math.floor(now.getTime() / 1000));
  return post("/v1/ingest/gmail", payload, { "x-pw-timestamp": ts, "x-pw-signature": await hmacHex(SECRETS.GMAIL_HMAC_SECRET!, `${ts}.${payload}`) });
}
const tg = (update: unknown) => post("/v1/telegram", JSON.stringify(update), { "x-telegram-bot-api-secret-token": SECRETS.TELEGRAM_WEBHOOK_SECRET! });
let mid = 0;
async function sendDoc(name: string, content: string) {
  files.set(name, content);
  await tg({ message: { chat: { id: 999 }, document: { file_id: name, file_name: name } } });
}
const tap = (data: string, from = 999) => tg({ callback_query: { id: `q${++mid}`, data, from: { id: from }, message: { message_id: mid, chat: { id: 999 }, text: "x" } } });
const sent = () => calls.filter((c) => c.method === "sendMessage");
const edits = () => calls.filter((c) => c.method === "editMessageText");
const lastButtons = () => {
  const kb = (sent().at(-1)!.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> } | undefined)?.inline_keyboard;
  return (kb ?? []).flat().map((b) => b.callback_data);
};
const spend = (s = "2026-10-29", e = "2026-11-28") => outflowBetween(db, s, e);
const rows = () => db.all<{ id: string; status: string; kind: string; amount_paise: number; merchant: string | null; category: string; reference: string | null }>(
  "SELECT id, status, kind, amount_paise, merchant, category, reference FROM transactions ORDER BY txn_date, first_seen_at");

describe("statement import via Telegram", () => {
  it("preview → commit: confirms SMS-backed rows, adds missed ones silently, reports malformed rows", async () => {
    await sms(F.sbiDebit("20.00", "CHAI POINT", "512345678901", "18Nov26"));
    const alertsBefore = sent().length;

    await sendDoc("sbi.csv", SBI_CSV);
    const preview = sent().at(-1)!.body.text as string;
    expect(preview).toContain("Account sbi_sb_0003");
    expect(preview).toContain("1 match payments already recorded");
    expect(preview).toContain("2 not seen before (₹1,250.50 of spending missed by alerts)");
    expect(preview).toContain("1 unreadable row(s) skipped: row 10");
    expect(await rows()).toHaveLength(1); // preview writes nothing to the ledger

    const commit = lastButtons().find((b) => b.startsWith("ic:"))!;
    await tap(commit);
    expect(edits().at(-1)!.body.text).toContain("1 confirmed existing · 2 added · 0 to review");
    const r = await rows();
    expect(r).toHaveLength(3);
    expect(r[0]).toMatchObject({ status: "confirmed", reference: "512345678901" });
    expect(r.every((x) => x.status === "confirmed")).toBe(true);
    expect(await spend()).toBe(2000 + 125050);
    expect(sent().length).toBe(alertsBefore + 1); // only the preview message: historical rows never ping

    await tap(commit); // double tap
    expect(await rows()).toHaveLength(3);
  });

  it("scenario 15: uploading the same statement again changes nothing", async () => {
    await sendDoc("a.csv", SBI_CSV);
    await tap(lastButtons().find((b) => b.startsWith("ic:"))!);
    const before = await spend();
    await sendDoc("a-again.csv", SBI_CSV);
    expect(sent().at(-1)!.body.text).toContain("3 already imported earlier (skipped)");
    expect(sent().at(-1)!.body.text).toContain("Nothing new to import");
    expect(await spend()).toBe(before);
  });

  it("scenarios 11 + 12 + 16: card statement with two identical purchases and shifted posting dates pairs one-to-one", async () => {
    await gmail(F.idfcSpend("20.00", "ISMAIL M", "17 NOV 2026"));
    await gmail(F.idfcSpend("20.00", "ISMAIL M", "17 NOV 2026"));
    await gmail(F.idfcSpend("800.00", "SWIGGY", "15 NOV 2026"));
    await gmail(F.idfcSpend("333.00", "PHANTOM SHOP", "16 NOV 2026")); // not in statement
    const csv = ["IDFC FIRST Bank Credit Card Statement", "Card Number: XXXX0001", "Statement Period: 01/11/2026 to 19/11/2026", "",
      "Transaction Date,Transaction Details,Amount",
      "19/11/2026,ISMAIL M,20.00 Dr", "19/11/2026,ISMAIL M,20.00 Dr", "17/11/2026,SWIGGY BANGALORE,800.00 Dr",
      "18/11/2026,SPOTIFY,119.00 Dr"].join("\n");
    await sendDoc("card.csv", csv);
    expect(sent().at(-1)!.body.text).toContain("3 match payments already recorded");
    expect(sent().at(-1)!.body.text).toContain("1 recorded alert(s) aren't in this statement");
    await tap(lastButtons().find((b) => b.startsWith("ic:"))!);
    expect(await spend()).toBe(2000 + 2000 + 80000 + 33300 + 11900);

    // The phantom alert goes to review; removing it takes it out of totals.
    await tg({ message: { chat: { id: 999 }, text: "/review" } });
    const voidBtn = lastButtons().find((b) => b.startsWith("v:"))!;
    expect(sent().at(-1)!.body.text).toContain("not found in the bank statement");
    await tap(voidBtn);
    expect(await spend()).toBe(2000 + 2000 + 80000 + 11900);
  });

  it("asks which account when the file doesn't say", async () => {
    await sms(F.sbiDebit("20.00", "X", "512345678901"));
    await gmail(F.idfcSpend("10.00", "Y"));
    await sendDoc("plain.csv", "Date,Narration,Debit,Credit\n18-11-2026,UPI/DR/512345678901/X/,20.00,\n");
    expect(sent().at(-1)!.body.text).toContain("Which account");
    const choice = lastButtons().find((b) => b.endsWith(":sbi_sb_0003"))!;
    await tap(choice);
    expect(edits().at(-1)!.body.text).toContain("1 match payments already recorded");
  });

  it("explains unsupported files instead of failing silently", async () => {
    await sendDoc("statement.pdf", "%PDF-1.7 binary");
    expect(sent().at(-1)!.body.text).toContain("Open the dashboard → More → Import");
    expect(await db.first("SELECT source, file_name, status FROM pending_documents")).toEqual({ source: "telegram", file_name: "statement.pdf", status: "pending" });
    await sendDoc("statement-again.pdf", "%PDF-1.7 binary");
    expect(sent().at(-1)!.body.text).toContain("already waiting");
    await sendDoc("photo.png", "\x89PNG....");
    expect(sent().at(-1)!.body.text).not.toContain("Open the dashboard");
  });

  it("API import works the same way", async () => {
    const auth = { authorization: `Bearer ${SECRETS.API_TOKEN}` };
    const r = await (await post("/v1/import?filename=s.csv", SBI_CSV, auth)).json() as { status: string; jobId: string };
    expect(r.status).toBe("preview");
    const c = await (await post(`/v1/import/${r.jobId}/commit`, "", auth)).json() as { ok: boolean };
    expect(c.ok).toBe(true);
    expect(await rows()).toHaveLength(3);
    expect((await post("/v1/import", SBI_CSV, {})).status).toBe(401);
  });
});

describe("corrections from Telegram", () => {
  it("one tap categorises; 'always' creates a rule used by later payments and back-applied", async () => {
    await gmail(F.idfcSpend("150.00", "SHARMA DAIRY", "18 NOV 2026"));
    await gmail(F.idfcSpend("90.00", "SHARMA DAIRY", "19 NOV 2026"));
    const [first, second] = await rows();
    expect(lastButtons()).toContain(`c:${second!.id}:0`); // uncategorised alert carries the picker
    await tap(`c:${first!.id}:0`);
    expect(edits().at(-1)!.body.text).toContain("Groceries");
    await tap(`r:${first!.id}:0`);
    expect(edits().at(-1)!.body.text).toContain("also applied to 1 earlier payment");
    expect((await rows()).map((r) => r.category)).toEqual(["Groceries", "Groceries"]);
    await gmail(F.idfcSpend("60.00", "SHARMA DAIRY", "20 NOV 2026"));
    expect((await rows()).at(-1)!.category).toBe("Groceries");
    expect(await db.first("SELECT COUNT(*) AS n FROM review_items WHERE status='open'")).toEqual({ n: 0 });
  });

  it("gateway merchants (ICICI) can be categorised but never become rules", async () => {
    await gmail(F.idfcSpend("511.00", "ICICI"));
    const [t] = await rows();
    await tap(`c:${t!.id}:1`);
    expect(edits().at(-1)!.body.reply_markup).toBeUndefined(); // no "always" option offered
    expect(await db.first("SELECT COUNT(*) AS n FROM category_rules")).toEqual({ n: 0 });
  });

  it("marking a payment as own transfer removes it from spend", async () => {
    await sms(F.sbiDebit("5000", "SOMEONE", "512345678930"));
    const [t] = await rows();
    await tap(`c:${t!.id}:11`);
    expect(await spend()).toBe(0);
  });

  it("buttons from anyone but the owner are ignored", async () => {
    await gmail(F.idfcSpend("150.00", "SHARMA DAIRY"));
    const [t] = await rows();
    await tap(`c:${t!.id}:0`, 12345);
    expect((await rows())[0]!.category).toBe("Uncategorised");
  });
});

describe("duplicates: merge and unmerge", () => {
  it("uncertain statement match → review → merge counts once → unmerge restores", async () => {
    await gmail(F.idfcSpend("450.00", "ZOMATO", "17 NOV 2026"));
    const csv = "Card Number: XXXX0001\nIDFC FIRST credit card\nTransaction Date,Transaction Details,Amount\n18/11/2026,SWIGGY LTD,450.00 Dr\n";
    await sendDoc("c.csv", csv);
    expect(sent().at(-1)!.body.text).toContain("1 uncertain match(es)");
    await tap(lastButtons().find((b) => b.startsWith("ic:"))!);
    expect(await spend()).toBe(90000); // both counted until reviewed (conservative)
    await tg({ message: { chat: { id: 999 }, text: "/review" } });
    const merge = lastButtons().find((b) => b.startsWith("m:"))!;
    await tap(merge);
    expect(await spend()).toBe(45000);
    const voided = (await rows()).find((r) => r.status === "void")!;
    const r = await post(`/v1/transactions/${voided.id}/unmerge`, "", { authorization: `Bearer ${SECRETS.API_TOKEN}` });
    expect(await r.json()).toEqual({ ok: true });
    expect(await spend()).toBe(90000);
  });
});

describe("self-transfers", () => {
  it("a known transfer out pairs with the matching credit in another own account", async () => {
    await sms(F.sbiDebit("20000", "TEST USER", "512345678940"));
    await sms(F.idfcSavingsSms("credited", "20,000.00", "IMPS Ref No 612345678941", "19/11/26"), "JD-IDFCFB");
    const r = await rows();
    expect(r.map((x) => x.kind)).toEqual(["transfer", "transfer"]);
    expect(await db.first("SELECT COUNT(*) AS n FROM transactions WHERE pair_txn_id IS NOT NULL")).toEqual({ n: 2 });
  });

  it("an unknown debit + matching credit elsewhere goes to review; confirming makes both transfers", async () => {
    await sms(F.idfcSavingsSms("debited", "15,000.00", "IMPS Ref No 612345678950", "19/11/26"), "JD-IDFCFB");
    await sms(F.sbiCredit("15000", "512345678951"));
    expect(await spend()).toBe(1500000);
    await tg({ message: { chat: { id: 999 }, text: "/review" } });
    await tap(lastButtons().find((b) => b.startsWith("t:"))!);
    expect((await rows()).map((x) => x.kind)).toEqual(["transfer", "transfer"]);
    expect(await spend()).toBe(0);
  });
});

describe("salary guess vs own transfers", () => {
  it("a large credit matching a debit from another own account is a transfer, not salary (either arrival order)", async () => {
    await sms(F.sbiDebit("250000", "TEST USER", "512345678960"));
    await sms(F.idfcSavingsSms("credited", "2,50,000.00", "IMPS Ref No 612345678961", "19/11/26"), "JD-IDFCFB");
    expect((await rows()).map((x) => x.kind)).toEqual(["transfer", "transfer"]);
    expect(await db.first("SELECT COUNT(*) AS n FROM transactions WHERE category = 'Salary'")).toEqual({ n: 0 });
  });
  it("credit first, unnamed debit later: the salary guess is undone by pairing review", async () => {
    await sms(F.idfcSavingsSms("credited", "2,50,000.00", "IMPS Ref No 612345678962", "19/11/26"), "JD-IDFCFB");
    expect((await rows())[0]).toMatchObject({ kind: "income", category: "Salary" });
    await sms(F.sbiDebit("250000", "SOMEONE", "512345678963"));
    await tg({ message: { chat: { id: 999 }, text: "/review" } });
    const t = lastButtons().find((b) => b.startsWith("t:"));
    expect(t).toBeDefined();
    await tap(t!);
    expect((await rows()).map((x) => x.kind)).toEqual(["transfer", "transfer"]);
  });
});

describe("parser replay", () => {
  it("re-parses stored unparsed messages without live alerts", async () => {
    await db.run(`INSERT INTO raw_events (id, source, source_event_id, sender, body, received_at, ingested_at, live, status, parser, detail)
      VALUES ('r1','sms','h1','VM-SBIUPI',?, ?, ?, 1, 'unparsed', 'sbi_sms_v0', 'old parser')`,
      F.sbiDebit("75", "OLD FORMAT SHOP", "512345678960"), now.toISOString(), now.toISOString());
    const before = sent().length;
    await tg({ message: { chat: { id: 999 }, text: "/replay" } });
    expect(sent().at(-1)!.body.text).toContain("1 recovered");
    expect(await rows()).toHaveLength(1);
    expect(sent().length).toBe(before + 1);
    await tg({ message: { chat: { id: 999 }, text: "/replay" } });
    expect(await rows()).toHaveLength(1);
  });
});
