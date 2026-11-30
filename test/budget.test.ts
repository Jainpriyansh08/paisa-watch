import { beforeEach, describe, expect, it } from "vitest";
import { cron, handle, type AppDeps, type Env } from "../src/app";
import { hmacHex, sha256Hex } from "../src/auth";
import { outflowBetween } from "../src/budget";
import { saveSetting } from "../src/config";
import type { Db } from "../src/db";
import * as F from "./helpers";
import { SBI_CSV } from "./helpers";

/** Cloudflare D1 Free plan: 50 queries per Worker invocation (https://developers.cloudflare.com/d1/platform/limits/). */
const FREE_PLAN_LIMIT = 50;

const SECRETS: Env = {
  TELEGRAM_BOT_TOKEN: "123:fake", TELEGRAM_CHAT_ID: "999", TELEGRAM_WEBHOOK_SECRET: "tg-secret-0123456789abcdef",
  SMS_INGEST_TOKEN: "sms-token-0123456789abcdef", GMAIL_HMAC_SECRET: "gmail-hmac-0123456789abcdef", API_TOKEN: "api-token-0123456789abcdef",
};

let inner: Db, d: AppDeps, used: number, peak: Array<[string, number]>, sends: Array<Record<string, unknown>>, files: Map<string, string>, failAfter: number | null;
const now = new Date("2026-11-20T12:00:00Z");

beforeEach(async () => {
  inner = F.makeDb(); peak = []; sends = []; files = new Map(); failAfter = null; used = 0;
  const tick = () => { used++; if (failAfter !== null && used > failAfter) throw new Error("simulated crash"); };
  const db: Db = {
    run: (s, ...p) => { tick(); return inner.run(s, ...p); },
    all: (s, ...p) => { tick(); return inner.all(s, ...p); },
    first: (s, ...p) => { tick(); return inner.first(s, ...p); },
    batch: (st) => { used += st.length - 1; tick(); return inner.batch(st); }, // count every statement
  };
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const dl = /\/file\/bot[^/]+\/(.+)$/.exec(url);
    if (dl) return new Response(files.get(dl[1]!) ?? "");
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (url.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: body.file_id, file_size: 10 } });
    if (url.endsWith("/sendMessage") || url.endsWith("/editMessageText")) sends.push(body);
    return Response.json({ ok: true, result: {} });
  }) as unknown as typeof fetch;
  d = { db, env: SECRETS, fetchFn, now: () => now, newId: F.seqId };
  await saveSetting(inner, "ownNames", ["TEST USER"]);
});

/** Runs one Worker invocation and records how many D1 queries it used. */
async function invoke(label: string, fn: () => Promise<unknown>): Promise<void> {
  used = 0;
  await fn();
  peak.push([label, used]);
}
const post = (path: string, body: string, headers: Record<string, string>) => handle(new Request(`https://pw.test${path}`, { method: "POST", headers, body }), d);
const sms = (t: string) => post("/v1/ingest/sms", JSON.stringify({ text: t, sender: "VM-SBIUPI" }), { authorization: `Bearer ${SECRETS.SMS_INGEST_TOKEN}` });
let gid = 0;
async function gmail(bodies: string[]) {
  const payload = JSON.stringify({ live: true, messages: bodies.map((b) => ({ id: `g${++gid}`, from: "noreply@idfcfirstbank.com", subject: "Debit Alert", body: b, receivedAt: now.toISOString() })) });
  const ts = String(Math.floor(now.getTime() / 1000));
  return post("/v1/ingest/gmail", payload, { "x-pw-timestamp": ts, "x-pw-signature": await hmacHex(SECRETS.GMAIL_HMAC_SECRET!, `${ts}.${payload}`) });
}
const tg = (u: unknown) => post("/v1/telegram", JSON.stringify(u), { "x-telegram-bot-api-secret-token": SECRETS.TELEGRAM_WEBHOOK_SECRET! });
const cmd = (text: string) => tg({ message: { chat: { id: 999 }, text } });
let qn = 0;
const tap = (data: string) => tg({ callback_query: { id: `q${++qn}`, data, from: { id: 999 }, message: { message_id: qn, chat: { id: 999 }, text: "x" } } });
const buttons = () => sends.flatMap((s) => ((s.reply_markup as { inline_keyboard?: Array<Array<{ callback_data: string }>> } | undefined)?.inline_keyboard ?? []).flat().map((b) => b.callback_data));

function bigCardStatement(n: number): string {
  const lines = ["IDFC FIRST Bank Credit Card Statement", "Card Number: XXXX0001", "Statement Period: 01/11/2026 to 19/11/2026", "", "Transaction Date,Transaction Details,Amount"];
  for (let i = 0; i < n; i++) lines.push(`${String(1 + (i % 19)).padStart(2, "0")}/11/2026,SHOP ${i % 7},${(i % 3) + 1}0.00 Dr`);
  return lines.join("\n");
}

describe("D1 Free-plan query budget", () => {
  it("every request type stays under 50 queries", async () => {
    await invoke("sms", () => sms(F.sbiDebit("20", "CHAI", "512345678901", "20Nov26")));
    await invoke("gmail x2", () => gmail([F.idfcSpend("150.00", "NEW SHOP", "20 NOV 2026"), F.idfcSpend("90.00", "SWIGGY", "20 NOV 2026")]));
    for (const c of ["/today", "/month", "/status", "/review", "/replay"]) await invoke(c, () => cmd(c));
    const t = await inner.first<{ id: string }>("SELECT id FROM transactions WHERE merchant = 'NEW SHOP'");
    await invoke("tap category", () => tap(`c:${t!.id}:0`));
    await invoke("tap rule", () => tap(`r:${t!.id}:0`));
    files.set("s.csv", SBI_CSV);
    await invoke("statement preview", () => tg({ message: { chat: { id: 999 }, document: { file_id: "s.csv", file_name: "s.csv" } } }));
    await invoke("commit tap", () => tap(buttons().find((b) => b.startsWith("ic:"))!));
    for (const c of ["* * * * *", "*/10 * * * *", "30 16 * * *"]) await invoke(`cron ${c}`, () => cron(d, c));
    const over = peak.filter(([, n]) => n > FREE_PLAN_LIMIT);
    expect(over, JSON.stringify(peak)).toEqual([]);
  });

  it("refuses Gmail batches larger than the per-request maximum", async () => {
    const r = await gmail([F.idfcSpend("1.00", "A"), F.idfcSpend("2.00", "B"), F.idfcSpend("3.00", "C")]);
    expect(r.status).toBe(413);
  });
});

describe("chunked statement import", () => {
  it("a 60-row statement finishes over several cron runs, each under budget, everything applied exactly once", async () => {
    // 10 live alerts that the statement also contains.
    for (let i = 0; i < 10; i++) await gmail([F.idfcSpend(`${(i % 3) + 1}0.00`, `SHOP ${i % 7}`, `${String(1 + (i % 19)).padStart(2, "0")} NOV 2026`)]);
    files.set("big.csv", bigCardStatement(60));
    await tg({ message: { chat: { id: 999 }, document: { file_id: "big.csv", file_name: "big.csv" } } });
    expect(String(sends.at(-1)!.text)).toContain("10 match payments already recorded");
    await invoke("commit tap", () => tap(buttons().find((b) => b.startsWith("ic:"))!));
    expect(String(sends.at(-1)!.text)).toContain("Importing");

    let runs = 0;
    while ((await inner.first<{ status: string }>("SELECT status FROM import_jobs"))!.status === "committing" && runs < 100) {
      await invoke(`cron run ${++runs}`, () => cron(d, "* * * * *"));
    }
    expect(peak.filter(([, n]) => n > FREE_PLAN_LIMIT), JSON.stringify(peak)).toEqual([]);
    expect(runs).toBeGreaterThan(1);
    expect(await inner.first("SELECT COUNT(*) AS n FROM transactions")).toEqual({ n: 60 });
    expect(await inner.first("SELECT COUNT(*) AS n FROM transactions WHERE status = 'confirmed'")).toEqual({ n: 60 });
    expect(await inner.first("SELECT COUNT(*) AS n FROM review_items WHERE reason IN ('not_in_statement','possible_duplicate')")).toEqual({ n: 0 });
    const expected = Array.from({ length: 60 }, (_, i) => ((i % 3) + 1) * 1000).reduce((a, b) => a + b, 0);
    expect(await outflowBetween(inner, "2026-11-01", "2026-11-30")).toBe(expected);
    const done = sends.filter((s) => String(s.text).startsWith("✅ Imported"));
    expect(done).toHaveLength(1);
    expect(String(done[0]!.text)).toContain("10 confirmed existing · 50 added");
    await cron(d, "* * * * *"); // nothing left to do, no second message
    expect(sends.filter((s) => String(s.text).startsWith("✅ Imported"))).toHaveLength(1);
  });

  it("a crash in the middle of a chunk resumes without duplicates (definition of done #15)", async () => {
    files.set("big.csv", bigCardStatement(30));
    await tg({ message: { chat: { id: 999 }, document: { file_id: "big.csv", file_name: "big.csv" } } });
    failAfter = 20;
    await tap(buttons().find((b) => b.startsWith("ic:"))!).catch(() => undefined);
    failAfter = null;
    for (let i = 0; i < 40 && (await inner.first<{ status: string }>("SELECT status FROM import_jobs"))!.status === "committing"; i++) {
      // The minute cron, a minute apart: the crashed chunk couldn't release its lease, which expires after 60 s.
      const t = new Date(now.getTime() + (i + 1) * 61_000);
      d.now = () => t;
      await cron(d, "* * * * *");
    }
    expect((await inner.first<{ status: string }>("SELECT status FROM import_jobs"))!.status).toBe("committed");
    expect(await inner.first("SELECT COUNT(*) AS n FROM transactions")).toEqual({ n: 30 });
    expect(await inner.first("SELECT COUNT(*) AS n FROM raw_events r WHERE NOT EXISTS (SELECT 1 FROM transaction_sources s WHERE s.raw_event_id = r.id)")).toEqual({ n: 0 });
  });
});

describe("orphan recovery", () => {
  it("a message stored but never applied (request died) is recovered by maintenance", async () => {
    const text = F.sbiDebit("99", "LOST SHOP", "512345678999", "20Nov26");
    const hash = await sha256Hex(`VM-SBIUPI|${text}`);
    await inner.run(`INSERT INTO raw_events (id, source, source_event_id, sender, body, received_at, ingested_at, live, status, parser)
      VALUES ('orphan','sms',?,'VM-SBIUPI',?, ?, ?, 1, 'parsed', 'sbi_sms_v1')`,
      hash, text, now.toISOString(), new Date(now.getTime() - 10 * 60_000).toISOString());
    // Re-sending the SMS is "already seen" — without recovery this payment would be lost.
    expect(await (await sms(text)).json()).toMatchObject({ status: "duplicate_event" });
    expect(await inner.first("SELECT COUNT(*) AS n FROM transactions")).toEqual({ n: 0 });
    await cron(d, "*/10 * * * *");
    expect(await inner.first("SELECT COUNT(*) AS n FROM transactions WHERE reference = '512345678999'")).toEqual({ n: 1 });
    await cron(d, "*/10 * * * *");
    expect(await inner.first("SELECT COUNT(*) AS n FROM transactions")).toEqual({ n: 1 });
  });
});
