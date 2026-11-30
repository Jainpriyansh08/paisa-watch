import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cron, handle, type AppDeps, type Env } from "../src/app";
import { loadConfig, saveSetting } from "../src/config";
import type { Db } from "../src/db";
import { commitJob, MAX_IMPORT_FAILURES } from "../src/importer";
import type { Deps } from "../src/ingest";
import * as F from "./helpers";
import { SBI_CSV } from "./helpers";

/** Cloudflare D1 Free plan: 50 queries per Worker invocation. */
const FREE_PLAN_LIMIT = 50;

const SECRETS: Env = {
  TELEGRAM_BOT_TOKEN: "123:fake", TELEGRAM_CHAT_ID: "999", TELEGRAM_WEBHOOK_SECRET: "tg-secret-0123456789abcdef",
  SMS_INGEST_TOKEN: "sms-token-0123456789abcdef", GMAIL_HMAC_SECRET: "gmail-hmac-0123456789abcdef", API_TOKEN: "api-token-0123456789abcdef",
};

let inner: Db, d: AppDeps, used: number, peak: Array<[string, number]>, sends: Array<Record<string, unknown>>, files: Map<string, string>;
/** Any query with this parameter throws: every chunk of that import job fails (its rows carry subject `import:<id>`). */
let poison: string | null;
const start = new Date("2026-11-20T12:00:00Z");
let clock: Date;

afterEach(() => { vi.restoreAllMocks(); });
beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined); // failed chunks are logged by the cron; expected here
  inner = F.makeDb(); peak = []; sends = []; files = new Map(); used = 0; poison = null; clock = start;
  const tick = (ps: unknown[]) => { used++; if (poison !== null && ps.includes(poison)) throw new Error("simulated poisoned row"); };
  const db: Db = {
    run: (s, ...p) => { tick(p); return inner.run(s, ...p); },
    all: (s, ...p) => { tick(p); return inner.all(s, ...p); },
    first: (s, ...p) => { tick(p); return inner.first(s, ...p); },
    batch: (st) => { used += st.length - 1; tick(st.flatMap((x) => x.params)); return inner.batch(st); }, // count every statement
  };
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const dl = /\/file\/bot[^/]+\/(.+)$/.exec(url);
    if (dl) return new Response(files.get(dl[1]!) ?? "");
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (url.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: body.file_id, file_size: 10 } });
    if (url.endsWith("/sendMessage") || url.endsWith("/editMessageText")) sends.push(body);
    return Response.json({ ok: true, result: {} });
  }) as unknown as typeof fetch;
  d = { db, env: SECRETS, fetchFn, now: () => clock, newId: F.seqId };
  await saveSetting(inner, "ownNames", ["TEST USER"]);
});

/** Runs one Worker invocation and records how many D1 queries it used. */
async function invoke<T>(label: string, fn: () => Promise<T>): Promise<T> {
  used = 0;
  const r = await fn();
  peak.push([label, used]);
  return r;
}
const minute = (n = 1) => { clock = new Date(clock.getTime() + n * 61_000); };
const tg = (u: unknown) => handle(new Request("https://pw.test/v1/telegram", { method: "POST", body: JSON.stringify(u),
  headers: { "x-telegram-bot-api-secret-token": SECRETS.TELEGRAM_WEBHOOK_SECRET! } }), d);
let qn = 0;
const tap = (data: string) => tg({ callback_query: { id: `q${++qn}`, data, from: { id: 999 }, message: { message_id: qn, chat: { id: 999 }, text: "x" } } });
const buttons = () => sends.flatMap((s) => ((s.reply_markup as { inline_keyboard?: Array<Array<{ callback_data: string }>> } | undefined)?.inline_keyboard ?? []).flat().map((b) => b.callback_data));
const texts = () => sends.map((s) => String(s.text));
const failMsgs = () => texts().filter((t) => t.includes("failed repeatedly"));
const doneMsgs = () => texts().filter((t) => t.startsWith("✅ Imported"));
type JobRow = { status: string; failures: number; lease_until: string | null; content: string | null; progress: string | null; summary: string | null };
const job = async (id: string) => (await inner.first<JobRow>("SELECT status, failures, lease_until, content, progress, summary FROM import_jobs WHERE id = ?", id))!;
const deps = async (): Promise<Deps> => ({ db: d.db, cfg: await loadConfig(d.db), now: d.now, newId: d.newId });

function bigCardStatement(n: number): string {
  const lines = ["IDFC FIRST Bank Credit Card Statement", "Card Number: XXXX0001", "Statement Period: 01/11/2026 to 19/11/2026", "", "Transaction Date,Transaction Details,Amount"];
  for (let i = 0; i < n; i++) lines.push(`${String(1 + (i % 19)).padStart(2, "0")}/11/2026,SHOP ${i % 7},${(i % 3) + 1}0.00 Dr`);
  return lines.join("\n");
}

/** Uploads a statement through Telegram and returns the new job id (status 'preview'). */
async function upload(name: string, content: string): Promise<string> {
  files.set(name, content);
  const before = new Set(buttons());
  await tg({ message: { chat: { id: 999 }, document: { file_id: name, file_name: name } } });
  const ic = buttons().find((b) => b.startsWith("ic:") && !before.has(b));
  expect(ic, texts().at(-1)).toBeDefined();
  return ic!.slice(3);
}
/** Marks a previewed job as committing, as if a commit had started and then left the rest to the cron. */
const startCommitting = (id: string) => inner.run("UPDATE import_jobs SET status = 'committing' WHERE id = ?", id);
const rowCount = async () => ({
  txns: (await inner.first<{ n: number }>("SELECT COUNT(*) AS n FROM transactions"))!.n,
  raws: (await inner.first<{ n: number }>("SELECT COUNT(*) AS n FROM raw_events"))!.n,
});

describe("an import whose chunk keeps failing", () => {
  it(`is stopped after ${MAX_IMPORT_FAILURES} attempts with one message, and a later healthy import still finishes`, async () => {
    const bad = await upload("bad.csv", SBI_CSV);
    await startCommitting(bad);
    poison = `import:${bad}`;

    for (let i = 1; i <= MAX_IMPORT_FAILURES; i++) {
      await invoke(`cron failing ${i}`, () => cron(d, "* * * * *")); // the cron itself must not throw
      const j = await job(bad);
      expect(j.failures).toBe(i);
      expect(j.lease_until).toBeNull(); // a failed chunk releases its lease
      expect(j.status).toBe(i < MAX_IMPORT_FAILURES ? "committing" : "failed");
      minute();
    }
    const j = await job(bad);
    expect(j.content).toBeNull();
    expect(JSON.parse(j.summary!)).toMatchObject({ error: "simulated poisoned row", committed: { created: 0, linked: 0, review: 0, skipped: 0 } });
    expect(failMsgs()).toHaveLength(1);
    expect(failMsgs()[0]).toContain("Nothing more from that file will be applied");
    expect(await rowCount()).toEqual({ txns: 0, raws: 0 });

    // Further cron runs leave the failed job alone and send nothing more.
    for (let i = 0; i < 3; i++) { await invoke("cron idle", () => cron(d, "* * * * *")); minute(); }
    expect(failMsgs()).toHaveLength(1);
    expect((await job(bad)).failures).toBe(MAX_IMPORT_FAILURES);
    // Continuing it by hand is refused.
    expect(await commitJob(await deps(), bad)).toEqual({ ok: false, error: "This import failed and was stopped." });

    // A healthy import started later is finished by the cron.
    const good = await upload("good.csv", bigCardStatement(40));
    await invoke("commit tap", () => tap(`ic:${good}`));
    expect(texts().at(-1)).toContain("to go");
    for (let i = 0; i < 30 && (await job(good)).status === "committing"; i++) { await invoke(`cron good ${i}`, () => cron(d, "* * * * *")); minute(); }
    expect((await job(good)).status).toBe("committed");
    expect((await rowCount()).txns).toBe(40);
    expect(doneMsgs()).toHaveLength(1);
    expect(failMsgs()).toHaveLength(1);
    expect(peak.filter(([, n]) => n > FREE_PLAN_LIMIT), JSON.stringify(peak)).toEqual([]);
  });

  it("does not starve an import queued behind it: jobs with fewer failures go first", async () => {
    const bad = await upload("bad.csv", SBI_CSV);
    await startCommitting(bad);
    const good = await upload("good.csv", bigCardStatement(40));
    await startCommitting(good);
    poison = `import:${bad}`;

    await invoke("cron 1", () => cron(d, "* * * * *")); // oldest first: the bad job fails once
    expect((await job(bad)).failures).toBe(1);
    minute();
    let runs = 0;
    while ((await job(good)).status === "committing" && runs < 30) { await invoke(`cron good ${++runs}`, () => cron(d, "* * * * *")); minute(); }
    expect((await job(good)).status).toBe("committed");
    expect((await job(bad)).failures).toBe(1); // untouched while the healthy job was running
    expect(runs).toBeGreaterThan(1);

    while ((await job(bad)).status === "committing" && runs < 40) { await invoke(`cron bad ${++runs}`, () => cron(d, "* * * * *")); minute(); }
    expect((await job(bad)).status).toBe("failed");
    expect(failMsgs()).toHaveLength(1);
    expect(doneMsgs()).toHaveLength(1);
    expect((await rowCount()).txns).toBe(40);
    expect(peak.filter(([, n]) => n > FREE_PLAN_LIMIT), JSON.stringify(peak)).toEqual([]);
  });
});

describe("import lease", () => {
  it("while another caller holds the lease, a chunk does nothing; once it expires, the chunk proceeds", async () => {
    const id = await upload("big.csv", bigCardStatement(30));
    await startCommitting(id);
    const leaseUntil = new Date(clock.getTime() + 30_000).toISOString();
    await inner.run("UPDATE import_jobs SET lease_until = ? WHERE id = ?", leaseUntil, id);
    const before = { job: await job(id), rows: await rowCount() };

    const r = await invoke("leased commit", async () => commitJob(await deps(), id));
    expect(r).toEqual({ ok: true, done: false, processed: 0, remaining: null });
    expect(peak.at(-1)![1]).toBeLessThanOrEqual(5);
    expect({ job: await job(id), rows: await rowCount() }).toEqual(before);

    // The cron skips a leased job; the Telegram button says it's in progress without numbers.
    await cron(d, "* * * * *");
    expect({ job: await job(id), rows: await rowCount() }).toEqual(before);
    await tap(`ic:${id}`);
    expect(texts().at(-1)).toMatch(/^⏳ Importing… I'll finish in the background/);
    expect({ job: await job(id), rows: await rowCount() }).toEqual(before);

    minute(); // the lease (30 s) has expired
    const r2 = await commitJob(await deps(), id);
    expect(r2).toMatchObject({ ok: true, done: false });
    const processed = (r2 as { processed: number }).processed;
    expect(processed).toBeGreaterThan(0);
    expect((r2 as { remaining: number | null }).remaining).toBe(30 - processed);
    const after = await job(id);
    expect(after.lease_until).toBeNull(); // released at the end of the chunk
    expect(JSON.parse(after.progress!).created).toBe(processed);
    expect((await rowCount()).txns).toBe(processed);
  });

  it("two callers at once: only one runs the chunk, and the progress counts stay right", async () => {
    const id = await upload("big.csv", bigCardStatement(30));
    await startCommitting(id);
    const dp = await deps();
    let rounds = 0;
    for (; (await job(id)).status === "committing" && rounds < 30; rounds++) {
      const rs = await Promise.all([commitJob(dp, id), commitJob(dp, id), commitJob(dp, id)]);
      expect(rs.filter((r) => r.ok && !r.done && r.remaining === null)).toHaveLength(2); // the other two found it leased
      minute();
    }
    expect(rounds).toBeGreaterThan(1);
    expect((await job(id)).status).toBe("committed");
    const { summary } = await job(id);
    expect(JSON.parse(summary!).committed).toEqual({ created: 30, linked: 0, review: 0, skipped: 0 });
    expect((await rowCount()).txns).toBe(30);
    expect(await inner.first("SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'import_job' AND action = 'committed'")).toEqual({ n: 1 });
  });
});
