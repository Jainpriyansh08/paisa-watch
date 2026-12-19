import { beforeEach, describe, expect, it } from "vitest";
import { handle, type AppDeps, type Env } from "../src/app";
import { outflowBetween } from "../src/budget";
import { saveSetting } from "../src/config";
import type { Db } from "../src/db";
import * as F from "./helpers";
import { SBI_CSV } from "./helpers";

const SECRETS: Env = {
  TELEGRAM_BOT_TOKEN: "123:fake", TELEGRAM_CHAT_ID: "999", TELEGRAM_WEBHOOK_SECRET: "tg-secret-0123456789abcdef",
  SMS_INGEST_TOKEN: "sms-token-0123456789abcdef", GMAIL_HMAC_SECRET: "gmail-hmac-0123456789abcdef", API_TOKEN: "api-token-0123456789abcdef",
};
const ORIGIN = "https://pw.test";

let inner: Db, d: AppDeps, now: Date, tgTexts: string[], used: number, peaks: Array<[string, number]>;
beforeEach(async () => {
  inner = F.makeDb(); tgTexts = []; peaks = []; used = 0; now = new Date("2026-11-20T12:00:00Z");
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
  return handle(new Request(`${ORIGIN}${path}`, { ...init, headers }), d);
};
async function measure(label: string, p: Promise<Response>): Promise<Response> { used = 0; const r = await p; peaks.push([label, used]); return r; }

/** Full sign-in through the real flow: request link → Telegram message → confirm page → POST → cookie. */
async function signIn(): Promise<string> {
  const r = await req("/auth/request-link", { method: "POST", pw: true });
  expect(r.status).toBe(200);
  const token = /\/auth\/link\?t=([0-9a-f]{64})/.exec(tgTexts.at(-1)!)![1]!;
  const form = new URLSearchParams({ t: token });
  const res = await req("/auth/link", { method: "POST", body: form, headers: { "content-type": "application/x-www-form-urlencoded" } });
  expect(res.status).toBe(303);
  const cookie = res.headers.get("set-cookie")!;
  expect(cookie).toMatch(/pw_session=[0-9a-f]{64}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000/);
  return cookie.split(";")[0]!;
}
const get = (path: string, cookie: string) => req(path, { cookie });
const post = (path: string, cookie: string, json?: unknown) =>
  req(path, { method: "POST", cookie, pw: true, body: json === undefined ? undefined : JSON.stringify(json), headers: { "content-type": "application/json" } });
const sms = (t: string) => req("/v1/ingest/sms", { method: "POST", body: JSON.stringify({ text: t, sender: "VM-SBIUPI" }), headers: { authorization: `Bearer ${SECRETS.SMS_INGEST_TOKEN}` } });

describe("sign-in", () => {
  it("needs the X-PW header to request a link (no cross-site triggering)", async () => {
    expect((await req("/auth/request-link", { method: "POST" })).status).toBe(403);
    expect(tgTexts).toHaveLength(0);
  });

  it("the link page doesn't sign in by itself (prefetch/preview safe); POST does, once", async () => {
    await req("/auth/request-link", { method: "POST", pw: true });
    const token = /t=([0-9a-f]{64})/.exec(tgTexts[0]!)![1]!;
    const page = await req(`/auth/link?t=${token}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<form method="post" action="/auth/link">');
    expect(page.headers.get("set-cookie")).toBeNull();
    const body = new URLSearchParams({ t: token });
    const ok = await req("/auth/link", { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(ok.status).toBe(303);
    const again = await req("/auth/link", { method: "POST", body: new URLSearchParams({ t: token }), headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(again.status).toBe(400);
  });

  it("links expire after 10 minutes", async () => {
    await req("/auth/request-link", { method: "POST", pw: true });
    const token = /t=([0-9a-f]{64})/.exec(tgTexts[0]!)![1]!;
    now = new Date(now.getTime() + 11 * 60_000);
    const r = await req("/auth/link", { method: "POST", body: new URLSearchParams({ t: token }), headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(r.status).toBe(400);
  });

  it("rate-limits link requests (3 per 10 minutes)", async () => {
    for (let i = 0; i < 3; i++) expect((await req("/auth/request-link", { method: "POST", pw: true })).status).toBe(200);
    expect((await req("/auth/request-link", { method: "POST", pw: true })).status).toBe(429);
    expect(tgTexts).toHaveLength(3);
  });

  it("/dashboard in Telegram sends a link to the owner only", async () => {
    await req("/v1/telegram", { method: "POST", headers: { "x-telegram-bot-api-secret-token": SECRETS.TELEGRAM_WEBHOOK_SECRET! },
      body: JSON.stringify({ message: { chat: { id: 999 }, text: "/dashboard" } }) });
    expect(tgTexts.at(-1)).toContain(`${ORIGIN}/auth/link?t=`);
    await req("/v1/telegram", { method: "POST", headers: { "x-telegram-bot-api-secret-token": SECRETS.TELEGRAM_WEBHOOK_SECRET! },
      body: JSON.stringify({ message: { chat: { id: 4242 }, text: "/dashboard" } }) });
    expect(tgTexts).toHaveLength(1);
  });
});

describe("sessions and request protection", () => {
  it("API needs a session; changes also need X-PW", async () => {
    expect((await req("/api/summary")).status).toBe(401);
    expect((await req("/api/summary", { cookie: "pw_session=" + "a".repeat(64) })).status).toBe(401);
    const c = await signIn();
    expect((await get("/api/summary", c)).status).toBe(200);
    const noHeader = await req("/api/settings", { method: "POST", cookie: c, body: JSON.stringify({ cycleLimitPaise: 1 }) });
    expect(noHeader.status).toBe(403);
  });

  it("sign out revokes this session; sign out everywhere revokes all", async () => {
    const a = await signIn(), b = await signIn();
    expect((await post("/api/logout", a)).headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await get("/api/summary", a)).status).toBe(401);
    expect((await get("/api/summary", b)).status).toBe(200);
    const c = await signIn();
    expect(await (await post("/api/logout-all", c)).json()).toMatchObject({ revoked: 2 });
    expect((await get("/api/summary", b)).status).toBe(401);
  });

  it("sessions expire after 30 days", async () => {
    const c = await signIn();
    now = new Date(now.getTime() + 31 * 86_400_000);
    expect((await get("/api/summary", c)).status).toBe(401);
  });

  it("security headers on app shell and API; CSP has no unsafe-inline", async () => {
    for (const r of [await req("/"), await req("/app.js"), await req("/api/summary")]) {
      const csp = r.headers.get("content-security-policy")!;
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toContain("unsafe");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("serves the shell with ETags (304 when unchanged) and PNG icons as binary", async () => {
    const r = await req("/");
    expect(r.headers.get("content-type")).toContain("text/html");
    expect(await r.text()).toContain('<script type="module" src="/app.js">');
    const etag = r.headers.get("etag")!;
    expect((await req("/", { headers: { "if-none-match": etag } })).status).toBe(304);
    const png = new Uint8Array(await (await req("/icons/apple-touch-icon.png")).arrayBuffer());
    expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect((await req("/sw.js")).headers.get("content-type")).toContain("javascript");
  });
});

describe("dashboard API", () => {
  it("lists transactions with filters, exact cursor pagination and filter totals", async () => {
    const c = await signIn();
    for (let i = 0; i < 120; i++, now = new Date(now.getTime() + 3000)) await sms(F.sbiDebit(`${i + 1}`, i % 2 ? "SWIGGY" : "BLINKIT", `51234567${String(1000 + i)}`, `${String((i % 19) + 1).padStart(2, "0")}Nov26`));
    const seen = new Set<string>();
    let cursor: string | null = null, pages = 0;
    do {
      const r = await (await get(`/api/transactions${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, c)).json() as { items: Array<{ id: string; txn_date: string }>; nextCursor: string | null };
      r.items.forEach((t) => { expect(seen.has(t.id)).toBe(false); seen.add(t.id); });
      cursor = r.nextCursor; pages++;
    } while (cursor);
    expect(seen.size).toBe(120);
    expect(pages).toBe(3);
    const sw = await (await get("/api/transactions?q=swiggy&from=2026-11-01&to=2026-11-10", c)).json() as { items: Array<{ merchant: string }>; totals: { outflowPaise: number; count: number } };
    expect(sw.items.every((t) => t.merchant === "SWIGGY")).toBe(true);
    const expected = await inner.first<{ s: number; n: number }>("SELECT SUM(amount_paise) AS s, COUNT(*) AS n FROM transactions WHERE merchant='SWIGGY' AND txn_date BETWEEN '2026-11-01' AND '2026-11-10'");
    expect(sw.totals).toEqual({ outflowPaise: expected!.s, count: expected!.n });
  });

  it("rejects a malformed cursor with 400; a valid one still pages", async () => {
    const c = await signIn();
    for (let i = 0; i < 55; i++, now = new Date(now.getTime() + 3000)) await sms(F.sbiDebit(`${i + 1}`, "BLINKIT", `51234568${String(1000 + i)}`, "19Nov26"));
    for (const bad of ["garbage", "2026-11-19", "2026-11-19|x|id-1", "2026-11-19|2026-11-20T12:00:00.000Z", "2026-11-19|2026-11-20T12:00:00.000Z|a b", "|||"]) {
      const r = await get(`/api/transactions?cursor=${encodeURIComponent(bad)}`, c);
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ error: "bad_request" });
    }
    const first = await (await get("/api/transactions", c)).json() as { items: Array<{ id: string }>; nextCursor: string };
    expect(first.items).toHaveLength(50);
    const r = await get(`/api/transactions?cursor=${encodeURIComponent(first.nextCursor)}`, c);
    expect(r.status).toBe(200);
    const second = await r.json() as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(second.items).toHaveLength(5);
    expect(second.nextCursor).toBeNull();
    expect(second.items.some((t) => first.items.some((f) => f.id === t.id))).toBe(false);
  });

  it("detail shows provenance; edits are audited; void needs confirmation and can be restored", async () => {
    const c = await signIn();
    await sms(F.sbiDebit("350", "MOCK STORE", "512345678902", "19Nov26"));
    const id = (await inner.first<{ id: string }>("SELECT id FROM transactions"))!.id;
    const det = await (await get(`/api/transactions/${id}`, c)).json() as { sources: Array<{ source: string; body: string }> };
    expect(det.sources[0]).toMatchObject({ source: "sms" });
    expect(det.sources[0]!.body).toContain("Refno 512345678902");

    expect(await (await post(`/api/transactions/${id}/category`, c, { index: 0, always: true })).json()).toMatchObject({ ok: true, rule: { ok: true } });
    expect((await post(`/api/transactions/${id}/merchant`, c, { value: "Corner Store" })).status).toBe(200);
    expect((await post(`/api/transactions/${id}/note`, c, { value: "milk & eggs" })).status).toBe(200);
    expect(await inner.first("SELECT merchant, category, notes FROM transactions")).toEqual({ merchant: "Corner Store", category: "Groceries", notes: "milk & eggs" });

    expect((await post(`/api/transactions/${id}/void`, c, {})).status).toBe(400);
    expect((await post(`/api/transactions/${id}/void`, c, { confirm: true })).status).toBe(200);
    expect(await outflowBetween(inner, "2026-10-29", "2026-11-28")).toBe(0);
    // The same SMS arriving again after removal must not resurrect a duplicate via the reference index.
    expect((await post(`/api/transactions/${id}/restore`, c, {})).status).toBe(200);
    expect(await inner.first("SELECT status, reference FROM transactions")).toEqual({ status: "provisional", reference: "512345678902" });
    expect(await outflowBetween(inner, "2026-10-29", "2026-11-28")).toBe(35000);
    const audit = await inner.all<{ action: string }>("SELECT action FROM audit_log WHERE entity_id = ? ORDER BY at", id);
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["category_set", "merchant_set", "note_set", "voided", "restored"]));
  });

  it("manual entry for cash counts toward spending; invalid input is rejected", async () => {
    const c = await signIn();
    expect((await post("/api/transactions", c, { date: "2026-11-19", amountPaise: -5, direction: "debit", merchant: "X" })).status).toBe(400);
    expect((await post("/api/transactions", c, { date: "2026-11-19", amountPaise: 15000, direction: "debit", merchant: "Chai stall", menuIndex: 3 })).status).toBe(201);
    expect(await inner.first("SELECT account_id, kind, category, status FROM transactions")).toEqual({ account_id: "cash", kind: "expense", category: "Coffee", status: "confirmed" });
    expect(await outflowBetween(inner, "2026-10-29", "2026-11-28")).toBe(15000);
  });

  it("plan, caps and bills round-trip with validation", async () => {
    const c = await signIn();
    expect((await post("/api/settings", c, { cycleLimitPaise: -1 })).status).toBe(400);
    expect((await post("/api/settings", c, { cycleLimitPaise: 140_000_00, bufferPaise: 5_000_00 })).status).toBe(200);
    expect((await post("/api/caps", c, { category: "food delivery", limitPaise: 5_000_00 })).status).toBe(200);
    expect((await post("/api/bills", c, { name: "Rent landlord", amountPaise: 40_000_00, dueDay: 40 })).status).toBe(400);
    const bill = await (await post("/api/bills", c, { name: "Rent landlord", amountPaise: 40_000_00, dueDay: 1 })).json() as { id: string; kind: string };
    expect(bill.kind).toBe("rent");
    const s = await (await get("/api/summary", c)).json() as { summary: { limitPaise: number; bufferPaise: number; unpaidBillsPaise: number; safeToSpendPaise: number; caps: Array<{ category: string }> } };
    expect(s.summary).toMatchObject({ limitPaise: 140_000_00, bufferPaise: 5_000_00, unpaidBillsPaise: 40_000_00, safeToSpendPaise: 95_000_00 });
    expect(s.summary.caps[0]!.category).toBe("Food delivery");
    expect((await post(`/api/bills/${bill.id}/dismiss`, c)).status).toBe(200);
    expect((await post("/api/caps/delete", c, { category: "Food delivery" })).status).toBe(200);
  });

  it("statement import works from the dashboard, including the chunked commit loop", async () => {
    const c = await signIn();
    const r = await (await req("/api/import?filename=s.csv", { method: "POST", cookie: c, pw: true, body: SBI_CSV })).json() as { status: string; jobId: string };
    expect(r.status).toBe("preview");
    let done = false;
    for (let i = 0; i < 10 && !done; i++) done = ((await (await post(`/api/import/${r.jobId}/commit`, c)).json()) as { done?: boolean }).done === true;
    expect(done).toBe(true);
    expect(await inner.first("SELECT COUNT(*) AS n FROM transactions")).toEqual({ n: 3 });
  });

  it("review actions work from the dashboard", async () => {
    const c = await signIn();
    await sms(F.sbiDebit("75", "UNKNOWN PERSON", "512345678903", "19Nov26"));
    const items = (await (await get("/api/review", c)).json() as { items: Array<{ id: string; reason: string; txn_id: string }> }).items;
    expect(items[0]!.reason).toBe("uncategorised");
    expect((await post(`/api/review/${items[0]!.id}/keep`, c)).status).toBe(200);
    expect((await (await get("/api/review", c)).json() as { items: unknown[] }).items).toHaveLength(0);
  });

  it("an alert you confirmed ('It happened — keep') is not re-flagged by later statements", async () => {
    const c = await signIn();
    await sms(F.sbiDebit("75", "FRIEND", "512345678777", "19Nov26"));
    const importAndCommit = async (csv: string) => {
      const r = await (await req("/api/import", { method: "POST", cookie: c, pw: true, body: csv })).json() as { jobId: string };
      for (let i = 0; i < 10; i++) if (((await (await post(`/api/import/${r.jobId}/commit`, c)).json()) as { done?: boolean }).done) break;
    };
    await importAndCommit(SBI_CSV);
    const open = async () => (await (await get("/api/review", c)).json() as { items: Array<{ id: string; reason: string }> }).items.filter((i) => i.reason === "not_in_statement");
    const flagged = await open();
    expect(flagged).toHaveLength(1);
    await post(`/api/review/${flagged[0]!.id}/keep`, c);
    expect(await inner.first("SELECT status FROM transactions WHERE reference = '512345678777'")).toEqual({ status: "confirmed" });
    await importAndCommit(SBI_CSV.replace("Statement Summary", "19 Nov 2026,19 Nov 2026,TO TRANSFER-UPI/DR/512345678888/NEW SHOP/x/UPI--,,10.00,,1\nStatement Summary"));
    expect(await open()).toHaveLength(0);
  });

  it("export downloads everything as an attachment", async () => {
    const c = await signIn();
    const r = await get("/api/export", c);
    expect(r.headers.get("content-disposition")).toMatch(/attachment; filename="paisa-watch-2026-11-20.json"/);
    expect(Object.keys(await r.json() as object)).toEqual(expect.arrayContaining(["transactions", "obligations", "category_budgets", "settings"]));
  });

  it("every dashboard endpoint stays under the D1 Free plan's 50 queries", async () => {
    const c = await signIn();
    for (let i = 0; i < 30; i++) await sms(F.sbiDebit(`${i + 1}`, "SWIGGY", `51234568${String(1000 + i)}`, "19Nov26"));
    await post("/api/bills", c, { name: "Rent", amountPaise: 40_000_00, dueDay: 1 });
    await post("/api/caps", c, { category: "Food delivery", limitPaise: 5_000_00 });
    const id = (await inner.first<{ id: string }>("SELECT id FROM transactions"))!.id;
    for (const p of ["/api/summary", "/api/meta", "/api/transactions", "/api/transactions?q=swi&category=Food%20delivery", `/api/transactions/${id}`, "/api/review", "/api/bills", "/api/imports", "/api/status", "/api/export"]) {
      await measure(p, get(p, c));
    }
    await measure("category", post(`/api/transactions/${id}/category`, c, { index: 2, always: true }));
    await measure("import preview", req("/api/import", { method: "POST", cookie: c, pw: true, body: SBI_CSV }));
    expect(peaks.filter(([, n]) => n > 50), JSON.stringify(peaks)).toEqual([]);
  });
});

describe("re-read button", () => {
  it("POST /api/replay needs a session and the X-PW header, then records the stored message once, silently", async () => {
    await inner.run(`INSERT INTO raw_events (id, source, source_event_id, sender, body, received_at, ingested_at, live, status, parser, detail)
      VALUES ('r1','sms','h1','VM-SBIUPI',?, ?, ?, 1, 'unparsed', 'sbi_sms_v0', 'old parser')`,
      F.sbiDebit("75", "OLD FORMAT SHOP", "512345678960"), now.toISOString(), now.toISOString());
    expect((await req("/api/replay", { method: "POST", pw: true })).status).toBe(401);
    const c = await signIn();
    expect((await req("/api/replay", { method: "POST", cookie: c })).status).toBe(403);
    const before = tgTexts.length;
    expect(await (await post("/api/replay", c)).json()).toMatchObject({ examined: 1, recovered: 1, still: 0 });
    expect(await (await post("/api/replay", c)).json()).toMatchObject({ examined: 0, recovered: 0 });
    expect(await inner.first("SELECT COUNT(*) AS n FROM transactions")).toEqual({ n: 1 });
    expect(tgTexts.length).toBe(before);
  });
});
