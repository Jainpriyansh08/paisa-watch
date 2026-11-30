import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { handle, type AppDeps, type Env } from "../src/app";
import { hmacHex } from "../src/auth";
import { saveSetting } from "../src/config";
import type { Db } from "../src/db";
import { goalProgress, parseTargetDate } from "../src/goals";
import * as F from "./helpers";

const SECRETS: Env = {
  TELEGRAM_BOT_TOKEN: "123:fake", TELEGRAM_CHAT_ID: "999", TELEGRAM_WEBHOOK_SECRET: "tg-secret-0123456789abcdef",
  SMS_INGEST_TOKEN: "sms-token-0123456789abcdef", GMAIL_HMAC_SECRET: "gmail-hmac-0123456789abcdef", API_TOKEN: "api-token-0123456789abcdef",
};
let inner: Db, d: AppDeps, now: Date, tgTexts: string[], used: number, peaks: Array<[string, number]>;
beforeEach(async () => {
  inner = F.makeDb(); tgTexts = []; peaks = []; used = 0; now = new Date("2026-11-30T06:00:00Z");
  const db: Db = {
    run: (s, ...p) => { used++; return inner.run(s, ...p); }, all: (s, ...p) => { used++; return inner.all(s, ...p); },
    first: (s, ...p) => { used++; return inner.first(s, ...p); }, batch: (st) => { used += st.length; return inner.batch(st); },
  };
  const fetchFn = (async (_u: string, init?: RequestInit) => {
    const b = JSON.parse(String(init?.body ?? "{}"));
    if (b.text) tgTexts.push(String(b.text));
    return Response.json({ ok: true, result: {} });
  }) as unknown as typeof fetch;
  d = { db, env: SECRETS, fetchFn, now: () => now, newId: F.seqId };
  await saveSetting(inner, "ownNames", ["TEST USER"]);
});
const req = (path: string, init: RequestInit & { cookie?: string; pw?: boolean } = {}) => {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("cookie", init.cookie);
  if (init.pw) headers.set("x-pw", "1");
  return handle(new Request(`https://pw.test${path}`, { ...init, headers }), d);
};
async function signIn(): Promise<string> {
  await req("/auth/request-link", { method: "POST", pw: true });
  const token = /t=([0-9a-f]{64})/.exec(tgTexts.at(-1)!)![1]!;
  const res = await req("/auth/link", { method: "POST", body: new URLSearchParams({ t: token }), headers: { "content-type": "application/x-www-form-urlencoded" } });
  return res.headers.get("set-cookie")!.split(";")[0]!;
}
const post = (path: string, c: string, json?: unknown) => req(path, { method: "POST", cookie: c, pw: true, body: json === undefined ? undefined : JSON.stringify(json), headers: { "content-type": "application/json" } });
const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
async function sendDocument(payload: object, sig?: string) {
  const body = JSON.stringify(payload);
  const ts = String(Math.floor(now.getTime() / 1000));
  return req("/v1/ingest/document", { method: "POST", body, headers: { "x-pw-timestamp": ts, "x-pw-signature": sig ?? await hmacHex(SECRETS.GMAIL_HMAC_SECRET!, `${ts}.${body}`) } });
}
const pdf = new Uint8Array(readFileSync(`${import.meta.dirname}/fixtures/idfc-card-locked.pdf`));

describe("statement PDFs from Gmail", () => {
  it("signed upload is stored once, announced once, and rejected without a valid signature", async () => {
    expect((await sendDocument({ fileName: "x.pdf", contentB64: b64(pdf) }, "00")).status).toBe(401);
    const r = await sendDocument({ fileName: "Card_Statement_Nov.pdf", subject: "Your IDFC FIRST credit card statement", from: "statements@idfcfirstbank.com", contentB64: b64(pdf) });
    expect(await r.json()).toEqual({ ok: true, status: "stored" });
    expect(tgTexts.at(-1)).toContain("Statement received by email: Card_Statement_Nov.pdf");
    expect(tgTexts.at(-1)).toContain("never leaves your phone");
    expect(await (await sendDocument({ fileName: "again.pdf", contentB64: b64(pdf) })).json()).toEqual({ ok: true, status: "duplicate" });
    expect(tgTexts.filter((t) => t.includes("Statement received"))).toHaveLength(1);
  });

  it("rejects non-PDFs and oversized files", async () => {
    const r = await sendDocument({ fileName: "x.pdf", contentB64: b64(new TextEncoder().encode("hello")) });
    expect(r.status).toBe(422);
    const big = new Uint8Array(1_450_000); big.set([0x25, 0x50, 0x44, 0x46]);
    expect(await (await sendDocument({ fileName: "big.pdf", contentB64: b64(big) })).json()).toMatchObject({ status: "rejected", reason: "larger than 1.4 MB" });
  });

  it("dashboard lists the document, serves the exact bytes, and deletes the file once imported", async () => {
    await sendDocument({ fileName: "Card_Statement_Nov.pdf", contentB64: b64(pdf) });
    const c = await signIn();
    const list = await (await req("/api/documents", { cookie: c })).json() as { items: Array<{ id: string; file_name: string; size_bytes: number }> };
    expect(list.items).toMatchObject([{ file_name: "Card_Statement_Nov.pdf", size_bytes: pdf.length }]);
    expect(Object.keys(list.items[0]!)).not.toContain("content_b64"); // listing never ships the file
    const file = await req(`/api/documents/${list.items[0]!.id}/file`, { cookie: c });
    expect(file.headers.get("content-type")).toBe("application/pdf");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(pdf);
    expect((await req(`/api/documents/${list.items[0]!.id}/file`)).status).toBe(401);
    expect(await (await post(`/api/documents/${list.items[0]!.id}/imported`, c)).json()).toEqual({ ok: true });
    expect(await inner.first("SELECT status, content_b64 FROM pending_documents")).toEqual({ status: "imported", content_b64: null });
    expect((await req(`/api/documents/${list.items[0]!.id}/file`, { cookie: c })).status).toBe(404);
  });
});

describe("savings goals", () => {
  it("target dates: months and dates in the future only", () => {
    expect(parseTargetDate("2027-06", "2026-11-30")).toBe("2027-06-30");
    expect(parseTargetDate("jun 2027", "2026-11-30")).toBe("2027-06-30");
    expect(parseTargetDate("2027-02-15", "2026-11-30")).toBe("2027-02-15");
    expect(parseTargetDate("2026-10", "2026-11-30")).toBeNull();
    expect(parseTargetDate("2027-13", "2026-11-30")).toBeNull();
  });

  it("progress counts only payments to the chosen payee since the goal was set; monthly need is whole rupees", async () => {
    const c = await signIn();
    expect((await post("/api/goals", c, { name: "Emergency fund", targetPaise: 6_00_000_00, targetDate: "2027-05", savedPaise: 1_00_000_00 })).status).toBe(201);
    const id = (await inner.first<{ id: string }>("SELECT id FROM goals"))!.id;
    await inner.run("INSERT INTO accounts (id, kind, institution, mask, created_at) VALUES ('sbi_sb_0003','savings','SBI','0003',?)", now.toISOString());
    const add = (tid: string, date: string, paise: number, merchant: string, kind: string) => inner.run(
      `INSERT INTO transactions (id, account_id, direction, amount_paise, txn_date, kind, merchant, merchant_raw, bucket, category, status, first_seen_at, updated_at)
       VALUES (?, 'sbi_sb_0003', 'debit', ?, ?, ?, ?, ?, 'savings', 'Investments', 'confirmed', ?, ?)`, tid, paise, date, kind, merchant, merchant, now.toISOString(), now.toISOString());
    await add("t1", "2026-11-30", 25_000_00, "ZERODHA BROKING", "investment");
    await add("t2", "2026-11-29", 99_000_00, "ZERODHA BROKING", "investment"); // before the goal existed
    await add("t3", "2026-11-30", 10_000_00, "GROWW", "investment");            // different payee
    let [g] = await goalProgress(inner, "2026-11-30");
    expect(g).toMatchObject({ progressPaise: 1_00_000_00, contributedPaise: 0 }); // no payee set → nothing guessed
    expect((await post(`/api/goals/${id}`, c, { pattern: "zerodha" })).status).toBe(200);
    [g] = await goalProgress(inner, "2026-11-30");
    expect(g).toMatchObject({ contributedPaise: 25_000_00, progressPaise: 1_25_000_00, remainingPaise: 4_75_000_00, monthsLeft: 6, pct: 21 });
    expect(g!.monthlyNeededPaise! % 100).toBe(0);
    expect(g!.monthlyNeededPaise).toBe(Math.ceil(4_75_000_00 / 6 / 100) * 100);
    expect((await post(`/api/goals/${id}`, c, { archive: true })).status).toBe(200);
    expect(await goalProgress(inner, "2026-11-30")).toEqual([]);
  });

  it("/goal in Telegram, and /plan compares goals with pay-yourself-first", async () => {
    const tg = (text: string) => req("/v1/telegram", { method: "POST", headers: { "x-telegram-bot-api-secret-token": SECRETS.TELEGRAM_WEBHOOK_SECRET! },
      body: JSON.stringify({ message: { chat: { id: 999 }, text } }) });
    await tg("/goal Emergency fund 6L 2027-05");
    expect(tgTexts.at(-1)).toMatch(/✅ Goal added\.\n• Emergency fund: ₹0 of ₹6,00,000 \(0%\) · needs ~₹1,00,000\/month until 2027-05-31/);
    await tg("/goal Trip 1,00,000 2026-01");
    expect(tgTexts.at(-1)).toContain("Usage: /goal");
    await tg("/plan");
    expect(tgTexts.at(-1)).toContain("Goals:");
    expect(tgTexts.at(-1)).toMatch(/Pay-yourself-first covers your goals \(₹1,00,000\/month\) with ₹50,000 to spare|short/);
    await tg("/goals");
    expect(tgTexts.at(-1)).toContain("• Emergency fund: ₹0 of ₹6,00,000");
  });

  it("new endpoints stay under the D1 Free plan's 50 queries", async () => {
    const c = await signIn();
    await sendDocument({ fileName: "s.pdf", contentB64: b64(pdf) });
    await post("/api/goals", c, { name: "Goal", targetPaise: 1_00_000_00, targetDate: "2027-05", pattern: "ZERODHA" });
    const measure = async (label: string, p: Promise<Response>) => { used = 0; await p; peaks.push([label, used]); };
    await measure("documents", req("/api/documents", { cookie: c }));
    await measure("goals", req("/api/goals", { cookie: c }));
    await measure("document ingest", sendDocument({ fileName: "t.pdf", contentB64: b64(new Uint8Array([0x25, 0x50, 0x44, 0x46, 1, 2, 3])) }));
    expect(peaks.filter(([, n]) => n > 50), JSON.stringify(peaks)).toEqual([]);
  });
});
