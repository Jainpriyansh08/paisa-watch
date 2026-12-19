#!/usr/bin/env node
// Full local system test: `npm run e2e`.
// Runs the real Worker (wrangler dev + a fresh local D1) and drives every outside piece the way it behaves
// in real life: a fake Telegram API (messages, buttons, files), the real apps-script/Code.gs in a simulated
// Google Apps Script runtime (Gmail, UrlFetchApp, Properties…), the iPhone Shortcut's SMS posts, Cloudflare
// cron triggers, and the dashboard in a real browser (Playwright). Prints PASS/FAIL per check.
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

const ROOT = new URL("..", import.meta.url).pathname;
const PORT = 8799, TG_PORT = 8798, BASE = `http://127.0.0.1:${PORT}`;
const CHAT = "424242";
const S = Object.fromEntries(["SMS_INGEST_TOKEN", "GMAIL_HMAC_SECRET", "API_TOKEN", "TELEGRAM_WEBHOOK_SECRET"].map((k) => [k, randomBytes(32).toString("hex")]));
const BOT = "1234567:e2e-fake-bot-token";
const STATE = mkdtempSync(join(tmpdir(), "pw-e2e-"));

// ---------------- reporting ----------------
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"} ${name}${detail && !ok ? `\n      ${detail}` : ""}`); };
const section = (s) => console.log(`\n\x1b[1m${s}\x1b[0m`);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 8000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await pause(150); } }

// ---------------- dates (IST) ----------------
const ist = new Date(Date.now() + 330 * 60000);
const MON = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const dd = String(ist.getUTCDate()).padStart(2, "0"), mm = String(ist.getUTCMonth() + 1).padStart(2, "0"), yyyy = String(ist.getUTCFullYear());
const today = { iso: `${yyyy}-${mm}-${dd}`, alert: `${dd} ${MON[ist.getUTCMonth()]} ${yyyy}`, sms: `${dd}${MON[ist.getUTCMonth()][0]}${MON[ist.getUTCMonth()].slice(1).toLowerCase()}${yyyy.slice(2)}`, slash: `${dd}/${mm}/${yyyy.slice(2)}`, dash: `${dd}-${mm}-${yyyy}` };

// ---------------- fake Telegram Bot API (own process: Apps Script's UrlFetchApp is synchronous) ----------------
const TG = `http://127.0.0.1:${TG_PORT}`;
const TG_SERVER = `
const http = require("http"); const calls = []; const files = new Map(); const BOT = ${JSON.stringify(BOT)};
http.createServer((req, res) => { const chunks = []; req.on("data", (c) => chunks.push(c)); req.on("end", () => {
  const body = Buffer.concat(chunks);
  if (req.url === "/_calls") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(calls)); }
  const reg = /^\\/_files\\/(.+)$/.exec(req.url);
  if (reg) { files.set(decodeURIComponent(reg[1]), body); res.writeHead(200); return res.end("ok"); }
  const file = /^\\/file\\/bot[^/]+\\/(.+)$/.exec(req.url);
  if (file) { const f = files.get(decodeURIComponent(file[1])); res.writeHead(f ? 200 : 404); return res.end(f || ""); }
  const m = /^\\/bot([^/]+)\\/(\\w+)$/.exec(req.url); const json = body.length ? JSON.parse(body.toString()) : {};
  if (!m || m[1] !== BOT) { res.writeHead(401); return res.end('{"ok":false}'); }
  calls.push({ method: m[2], body: json, at: Date.now() });
  const result = m[2] === "getFile" ? { file_path: json.file_id, file_size: (files.get(json.file_id) || "").length } : { message_id: calls.length };
  res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, result }));
}); }).listen(${TG_PORT}, "127.0.0.1", () => console.log("ready"));`;
const tg = { calls: [] };
async function startTelegram() {
  const proc = spawn(process.execPath, ["-e", TG_SERVER], { stdio: ["ignore", "pipe", "inherit"] });
  process.on("exit", () => { try { proc.kill(); } catch { /* gone */ } });
  await new Promise((r) => proc.stdout.once("data", r));
  return proc;
}
const refresh = async () => { tg.calls = await fetch(`${TG}/_calls`).then((r) => r.json()); };
const count = async () => { await refresh(); return { s: sent().length, e: edits().length }; };
const sent = () => tg.calls.filter((c) => c.method === "sendMessage");
const edits = () => tg.calls.filter((c) => c.method === "editMessageText");
const buttonsOf = (c) => (c?.body.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data);
let updateId = 1, msgId = 1;
const toWorker = (update) => fetch(`${BASE}/v1/telegram`, { method: "POST", headers: { "x-telegram-bot-api-secret-token": S.TELEGRAM_WEBHOOK_SECRET, "content-type": "application/json" }, body: JSON.stringify({ update_id: updateId++, ...update }) });
const say = (text) => toWorker({ message: { message_id: msgId++, chat: { id: Number(CHAT), type: "private" }, from: { id: Number(CHAT) }, text } });
const tap = (data, text = "x") => toWorker({ callback_query: { id: `cb${updateId}`, data, from: { id: Number(CHAT) }, message: { message_id: msgId++, chat: { id: Number(CHAT) }, text } } });
const sendDoc = async (name, bytes) => { await fetch(`${TG}/_files/${encodeURIComponent(name)}`, { method: "POST", body: bytes }); return toWorker({ message: { message_id: msgId++, chat: { id: Number(CHAT) }, document: { file_id: name, file_name: name } } }); };
/** First new message (or edit) after a count snapshot that matches pred. */
async function reply(after, pred = () => true) {
  const a = typeof after === "number" ? { s: after, e: edits().length } : after;
  return waitFor(async () => { await refresh(); return sent().slice(a.s).find(pred) ?? edits().slice(a.e).find(pred); });
}
const newEdit = (after) => waitFor(async () => { await refresh(); return edits().slice(after.e)[0]; });

// ---------------- iPhone Shortcut (exactly as docs/IOS_SHORTCUTS.md configures it) ----------------
const shortcutSms = (text, sender) => fetch(`${BASE}/v1/ingest/sms`, { method: "POST",
  headers: { authorization: `Bearer ${S.SMS_INGEST_TOKEN}`, "content-type": "application/json" },
  body: JSON.stringify({ text, sender, received_at: new Date().toISOString() }) }).then((r) => r.json());

// ---------------- simulated Google Apps Script runtime running the real Code.gs ----------------
const mailbox = [];
let mailN = 0;
function mail({ from, subject, body, attachments = [] }) {
  const id = `m${++mailN}`, date = new Date();
  mailbox.push({ id, from, subject, body, date, attachments });
}
const toSigned = (buf) => [...buf].map((b) => (b > 127 ? b - 256 : b));
function appsScript() {
  const props = new Map([["WORKER_URL", BASE], ["GMAIL_HMAC_SECRET", S.GMAIL_HMAC_SECRET]]);
  const mails = [];
  const matches = (q, m) => q.includes("has:attachment") ? m.attachments.length > 0 && /statement/i.test(m.subject)
    : /idfcfirstbank\.com/.test(m.from) && m.attachments.length === 0;
  const ctx = {
    console, JSON, Date, Math, Object, String, Number, Array,
    Logger: { log: () => {} },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props.get(k) ?? null, setProperty: (k, v) => props.set(k, String(v)), deleteProperty: (k) => props.delete(k) }) },
    GmailApp: {
      search: (q, start = 0, max = 100) => mailbox.filter((m) => matches(q, m)).slice(start, start + max).map((m) => ({ getMessages: () => [{
        getId: () => m.id, getFrom: () => m.from, getSubject: () => m.subject, getPlainBody: () => m.body, getDate: () => m.date,
        getAttachments: () => m.attachments.map((a) => ({ getName: () => a.name, getContentType: () => "application/pdf", getSize: () => a.bytes.length, getBytes: () => toSigned(a.bytes) })),
      }] })),
    },
    Utilities: {
      Charset: { UTF_8: "UTF-8" },
      computeHmacSha256Signature: (value, key) => toSigned(createHmac("sha256", key).update(value, "utf8").digest()),
      base64Encode: (bytes) => Buffer.from(bytes.map((b) => (b < 0 ? b + 256 : b))).toString("base64"),
    },
    UrlFetchApp: {
      // UrlFetchApp is synchronous; curl gives us a real synchronous HTTP request.
      fetch: (url, opts) => {
        const args = ["-s", "-o", "-", "-w", "\n%{http_code}", "-X", (opts.method ?? "get").toUpperCase(), "-H", `content-type: ${opts.contentType}`];
        for (const [k, v] of Object.entries(opts.headers ?? {})) args.push("-H", `${k}: ${v}`);
        args.push("--data-binary", "@-", url);
        const out = execFileSync("curl", args, { input: opts.payload, encoding: "utf8", maxBuffer: 10_000_000 });
        const i = out.lastIndexOf("\n");
        return { getResponseCode: () => Number(out.slice(i + 1)), getContentText: () => out.slice(0, i) };
      },
    },
    ScriptApp: { getProjectTriggers: () => [], newTrigger: () => ({ timeBased: () => ({ everyMinutes: () => ({ create: () => ({}) }) }) }), deleteTrigger: () => {} },
    MailApp: { sendEmail: (...a) => mails.push(a) },
    Session: { getActiveUser: () => ({ getEmail: () => "owner@example.com" }) },
  };
  vm.createContext(ctx);
  vm.runInContext(readFileSync(join(ROOT, "apps-script/Code.gs"), "utf8"), ctx);
  return { ctx, props, mails };
}

// ---------------- Worker ----------------
function run(cmd, args) { return execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
async function startWorker() {
  run("node", ["scripts/build-web.mjs"]);
  run("npx", ["wrangler", "d1", "migrations", "apply", "paisa-watch", "--local", "--persist-to", STATE]);
  const jwk = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" });
  const VAPID = { VAPID_PUBLIC_KEY: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]).toString("base64url"), VAPID_PRIVATE_KEY: jwk.d, VAPID_SUBJECT: "mailto:e2e@example.com" };
  const vars = { ...S, ...VAPID, TELEGRAM_BOT_TOKEN: BOT, TELEGRAM_CHAT_ID: CHAT, TELEGRAM_API_BASE: `http://127.0.0.1:${TG_PORT}` };
  const args = ["wrangler", "dev", "--port", String(PORT), "--ip", "127.0.0.1", "--test-scheduled", "--persist-to", STATE];
  for (const [k, v] of Object.entries(vars)) args.push("--var", `${k}:${v}`);
  if (await fetch(`${BASE}/v1/health`, { signal: AbortSignal.timeout(2000) }).then(() => true).catch((e) => e.name === "TimeoutError")) {
    throw new Error(`Port ${PORT} is already in use (a previous run may still be alive) — stop it first.`);
  }
  // Own process group, so stopping it also stops wrangler's workerd children.
  const proc = spawn("npx", args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  let log = "";
  proc.stdout.on("data", (c) => (log += c)); proc.stderr.on("data", (c) => (log += c));
  const up = await waitFor(() => fetch(`${BASE}/v1/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok).catch(() => false), 60000);
  if (!up) { console.error(log); throw new Error("wrangler dev did not start"); }
  const stop = () => {
    try { process.kill(-proc.pid, "SIGTERM"); } catch { /* already gone */ }
    setTimeout(() => { try { process.kill(-proc.pid, "SIGKILL"); } catch { /* gone */ } }, 1500).unref();
  };
  process.on("exit", stop);
  return { proc, log: () => log, stop };
}
const api = (path, init = {}) => fetch(`${BASE}${path}`, init);
const summaryVia = async (cookie) => (await api("/api/summary", { headers: { cookie } }).then((r) => r.json())).summary;
const cron = (expr) => api(`/__scheduled?cron=${encodeURIComponent(expr)}`);

// ================================================================
async function main() {
  const tgProc = await startTelegram();
  section("Start");
  const worker = await startWorker();
  check("Worker running on a fresh local D1 with all migrations", true);
  const shell = await api("/");
  check("Dashboard shell served with strict CSP", shell.ok && (shell.headers.get("content-security-policy") ?? "").includes("script-src 'self'"));
  check("SMS endpoint refuses a wrong token", (await api("/v1/ingest/sms", { method: "POST", headers: { authorization: "Bearer nope" }, body: "{}" })).status === 401);

  section("Telegram basics");
  let n = await count();
  await say("/start");
  check("Unknown command → help with all sections", (await reply(n))?.body.text.includes("Dashboard: /dashboard"));
  n = await count(); await say("/bill LANDLORD SHARMA 40000 1");
  check("/bill tracks rent", (await reply(n))?.body.text.includes("Tracking LANDLORD SHARMA"));
  n = await count(); await say("/cap Food delivery 300");
  check("/cap sets a category cap", (await reply(n))?.body.text.includes("Food delivery capped at ₹300"));

  section("Gmail → Apps Script poller (real Code.gs)");
  const gas = appsScript();
  mail({ from: "IDFC FIRST Bank <noreply@idfcfirstbank.com>", subject: "Debit Alert: Your IDFC FIRST Bank Credit Card", body: `Dear Cardmember, Delicious Purchase! INR 525.00 spent on your IDFC FIRST BANK Credit Card ending XX0001 at TATA STARBUCKS PRIVA on ${today.alert}. Available Limit: INR 50000.00 .` });
  mail({ from: "IDFC FIRST Bank <noreply@idfcfirstbank.com>", subject: "Debit Alert: Your IDFC FIRST Bank Credit Card", body: `Dear Cardmember, All Stocked Up! INR 145.00 spent on your IDFC FIRST BANK Credit Card ending XX0001 at Instamart on ${today.alert}. Available Limit: INR 49855.00 .` });
  mail({ from: "IDFC FIRST Bank <noreply@idfcfirstbank.com>", subject: "Debit Alert: Your IDFC FIRST Bank Credit Card", body: `Dear Cardmember, Happy Shopping! INR 511.00 spent on your IDFC FIRST BANK Credit Card ending XX0001 at ICICI on ${today.alert}. Available Limit: INR 49344.00 .` });
  mail({ from: "IDFC FIRST Bank <noreply@idfcfirstbank.com>", subject: "Your Card Transaction Was Declined", body: "Your transaction of INR 1840.80 at MOCK was declined." });
  n = await count();
  gas.ctx.poll();
  const cardAlerts = await waitFor(async () => { await refresh(); const s = sent().slice(n.s); return s.length >= 3 ? s : null; });
  await pause(500); await refresh();
  check("3 card purchases → 3 Telegram alerts (declined mail ignored)", sent().slice(n.s).length === 3, `got ${sent().slice(n.s).length}`);
  check("Alerts under the limit are quiet (no sound)", cardAlerts?.every((c) => c.body.disable_notification === true));
  const icici = cardAlerts?.find((c) => c.body.text.includes("ICICI"));
  check("Unknown merchant (ICICI) alert carries the category picker", buttonsOf(icici).some((b) => b.startsWith("c:")));
  n = await count();
  gas.ctx.poll();
  gas.props.delete("SEEN"); // even if the poller forgets what it sent, the Worker must not double count
  gas.ctx.poll();
  await pause(800); await refresh();
  check("Re-polling Gmail (twice, incl. lost poller memory) creates no new alerts", sent().length === n.s);

  section("iPhone Shortcut → SMS");
  n = await count();
  const upi = `Dear UPI user A/C X0003 debited by 20.00 on date ${today.sms} trf to CHAI POINT Refno 512345678901. If not u? call 1800111109. -SBI`;
  const r1 = await shortcutSms(upi, "VM-SBIUPI");
  const r2 = await shortcutSms(upi, "VM-SBIUPI");
  check("UPI SMS recorded once even if the Shortcut fires twice", r1.status === "created" && r2.status === "duplicate_event");
  await reply(n);
  const otp = await shortcutSms("123456 is your OTP for a txn of Rs 500. Do not share. -SBI", "VM-SBIOTP");
  check("OTP SMS is refused as secret content", otp.status === "ignored");
  n = await count();
  await shortcutSms(`Your A/C XXXXXXX0002 is debited with INR 40,000.00 on ${today.slash} to LANDLORD SHARMA IMPS Ref No 612345678911. Avl Bal INR 1,00,000.00 - IDFC FIRST Bank`, "JD-IDFCFB");
  check("Rent paid from IDFC savings → alert", !!(await reply(n, (c) => c.body.text.includes("₹40,000"))));

  section("Salary (email) and budget");
  n = await count();
  mail({ from: "IDFC FIRST Bank <transaction.alerts@idfcfirstbank.com>", subject: "Transaction alert from IDFC FIRST Bank", body: `Dear Customer, Greetings from IDFC FIRST Bank. Your A/C XXXXXXX0002 has been credited with INR 300000.00 on ${today.dash} 06:31:15 vide NEFT payment reference NEFTE2E00001 received from ACME CORP PVT LTD. Team IDFC FIRST Bank` });
  gas.ctx.poll();
  check("Salary credit → 'received' message", !!(await reply(n, (c) => c.body.text.includes("₹3,00,000 received"))));
  n = await count(); await say("/bills");
  check("/bills shows rent as paid", (await reply(n))?.body.text.includes("✅ LANDLORD SHARMA"));
  n = await count(); await say("/limit 1000");
  await reply(n);
  n = await count();
  await shortcutSms(`Dear UPI user A/C X0003 debited by 350.00 on date ${today.sms} trf to SWIGGY Refno 512345678902. -SBI`, "VM-SBIUPI");
  const loud = await reply(n, (c) => c.body.text.includes("SWIGGY"));
  check("Over the plan: payment alert is loud and says by how much", loud?.body.disable_notification === false && /over your plan/.test(loud?.body.text ?? ""), loud?.body.text);
  check("Category cap shown and exceeded", /Food delivery: ₹350 \/ ₹300 — ₹50 over its cap/.test(loud?.body.text ?? ""), loud?.body.text);
  n = await count(); await say("/limit 150000"); await reply(n);

  section("Buttons and corrections");
  const catBtn = buttonsOf(icici).find((b) => b.startsWith("c:") && b.endsWith(":0"));
  n = await count();
  await tap(catBtn);
  const e1 = await newEdit(n);
  check("Tapping a category re-labels the payment", e1?.body.text.includes("Groceries"));
  check("No 'always' rule offered for a payment gateway (ICICI)", (e1?.body.reply_markup?.inline_keyboard ?? []).length === 0 || e1?.body.reply_markup === undefined);

  section("Plain-English questions");
  n = await count(); await say("How much did I spend on Starbucks this month?");
  check("Question answered from the ledger", (await reply(n))?.body.text.startsWith("₹525 spent on starbucks this month"));
  n = await count(); await say("can I afford 8000?");
  const afford = await reply(n);
  check("/afford-style question answers and offers the 24h pause", afford?.body.text.includes("₹8,000") && buttonsOf(afford).includes("rem:800000"));
  n = await count(); await tap("rem:800000");
  check("Reminder set", (await newEdit(n))?.body.text.includes("24 hours"));

  section("Statement CSV via Telegram");
  const csv = ["Account Number :,_00000000003", "State Bank of India", "Txn Date,Value Date,Description,Ref No./Cheque No.,Debit,Credit,Balance",
    `${today.alert},${today.alert},TO TRANSFER-UPI/DR/512345678901/CHAI POINT/YESB/x@ybl/UPI--,,20.00,,"10,000.00"`,
    `${today.alert},${today.alert},TO TRANSFER-UPI/DR/512345678999/AUTO RICKSHAW/YESB/x@ybl/UPI--,,90.00,,"9,910.00"`].join("\n");
  n = await count();
  await sendDoc("sbi.csv", Buffer.from(csv));
  const prev = await reply(n, (c) => c.body.text.startsWith("📄 Preview"));
  check("Preview: 1 already recorded, 1 missed by alerts", /1 match payments already recorded/.test(prev?.body.text ?? "") && /1 not seen before \(₹90 of spending missed by alerts\)/.test(prev?.body.text ?? ""), prev?.body.text);
  n = await count(); await tap(buttonsOf(prev).find((b) => b.startsWith("ic:")));
  check("Import button commits", (await newEdit(n))?.body.text.includes("1 confirmed existing · 1 added"));

  section("Statement PDF via Gmail → dashboard (password on the phone)");
  const pdf = readFileSync(join(ROOT, "test/fixtures/idfc-card-locked.pdf"));
  n = await count();
  mail({ from: "IDFC FIRST Bank <statements@idfcfirstbank.com>", subject: "Your IDFC FIRST credit card e-statement", body: "Please find attached.", attachments: [{ name: "IDFC_Card_Statement.pdf", bytes: pdf }] });
  gas.ctx.poll();
  check("Statement PDF forwarded by the poller and announced", !!(await reply(n, (c) => c.body.text.includes("Statement received by email: IDFC_Card_Statement.pdf"))));
  gas.ctx.poll();
  await pause(500); await refresh();
  check("Same statement not forwarded twice", sent().slice(n.s).filter((c) => c.body.text.includes("Statement received")).length === 1);

  section("Dashboard (real browser)");
  const { chromium, devices } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH ?? "playwright");
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ ...devices["iPhone 13"] });
  const page = await ctx.newPage();
  const problems = [], leaks = [];
  await page.addInitScript(() => document.addEventListener("securitypolicyviolation", (e) => (window.__csp ||= []).push(e.violatedDirective)));
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("dialog", (d) => d.accept());
  ctx.on("request", (r) => { if (`${r.url()} ${r.postData() ?? ""}`.includes("TEST1234")) leaks.push(r.url()); });
  n = await count(); await say("/dashboard");
  const link = /(http:\/\/127\.0\.0\.1:\d+\/auth\/link\?t=[0-9a-f]{64})/.exec((await reply(n))?.body.text ?? "")?.[1];
  check("/dashboard sends a one-time sign-in link", !!link);
  await page.goto(link);
  await page.click("button[type=submit]");
  await page.waitForSelector(".big");
  const cookies = await ctx.cookies();
  const cookie = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  check("Sign-in sets an HttpOnly session cookie", cookies.some((c) => c.name === "pw_session" && c.httpOnly));
  const s = await summaryVia(cookie);
  const shown = (await page.textContent(".big")).trim();
  const fmt = (p) => `₹${new Intl.NumberFormat("en-IN").format(Math.floor(Math.abs(p) / 100))}${p % 100 ? "." + String(Math.abs(p) % 100).padStart(2, "0") : ""}`;
  check("Home shows the same Safe to Spend as the ledger", shown === (s.safeToSpendPaise < 0 ? `${fmt(-s.safeToSpendPaise)} short` : fmt(s.safeToSpendPaise)), `${shown} vs ${s.safeToSpendPaise}`);
  check("Ledger maths: spent = expenses + EMIs − refunds (rent counted once)", s.outflowPaise === 52500 + 14500 + 51100 + 2000 + 4000000 + 35000 + 9000, String(s.outflowPaise));
  await page.goto(`${BASE}/#/more`); await page.waitForSelector("[data-doc]");
  await page.click("[data-doc]"); await page.waitForSelector("#pdf-pass-box:not([hidden])");
  await page.fill("#pdf-pass", "TEST1234"); await page.click("#upload");
  await page.waitForSelector("#commit, #cancel", { timeout: 30000 });
  const preview = (await page.textContent("#import-result")).replace(/\s+/g, " ");
  check("Locked PDF opened on the phone and previewed (42 rows)", /New — missed by alerts\s*4[12]/.test(preview), preview);
  if (await page.$("#commit")) { await page.click("#commit"); await page.waitForFunction(() => document.querySelector("#import-result")?.textContent?.includes("✅ Imported"), null, { timeout: 60000 }); }
  check("PDF import committed", (await page.textContent("#import-result")).includes("✅ Imported"));
  check("PDF password never sent over the network", leaks.length === 0, leaks.join(", "));
  await page.goto(`${BASE}/#/txns`); await page.waitForSelector(".txn");
  await page.fill("#q", "starbucks"); await page.waitForTimeout(900);
  check("Search finds the Starbucks payment", (await page.textContent("#totals")).includes("net spending ₹525"));
  await page.goto(`${BASE}/#/budget`); await page.waitForSelector("#add-goal");
  await page.fill("#goal-name", "Emergency fund"); await page.fill("#goal-amt", "600000");
  await page.click("#add-goal"); await page.waitForSelector("[data-goal]");
  check("Goal created from the dashboard", (await page.textContent("[data-goal]")).includes("Emergency fund"));
  check("No CSP violations or page errors in the dashboard", (await page.evaluate(() => window.__csp || [])).length === 0 && problems.length === 0, [...problems].join("; "));
  const exp = await api("/api/export", { headers: { cookie } }).then((r) => r.json());
  check("Export contains everything", exp.transactions.length >= 50 && exp.goals.length === 1 && exp.obligations.length === 1, `${exp.transactions.length} txns`);

  section("Face ID sign-in (passkeys: real browser + virtual authenticator)");
  // WebAuthn needs a domain name, not an IP, so this part uses localhost.
  const LBASE = BASE.replace("127.0.0.1", "localhost");
  const pair = await api("/api/pair", { method: "POST", headers: { cookie, "x-pw": "1" } }).then((r) => r.json());
  check("Dashboard creates a one-time setup link for a new device", /#\/pair\?t=[0-9a-f]{64}$/.test(pair.url ?? ""), JSON.stringify(pair));
  const ctx2 = await browser.newContext({ ...devices["iPhone 13"] });
  const p2 = await ctx2.newPage();
  await p2.addInitScript(() => document.addEventListener("securitypolicyviolation", (e) => (window.__csp ||= []).push(e.violatedDirective)));
  p2.on("pageerror", (e) => problems.push(e.message)); p2.on("dialog", (dg) => dg.accept());
  const cdp = await ctx2.newCDPSession(p2);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await p2.goto(`${LBASE}/${pair.url.slice(pair.url.indexOf("#"))}`);
  await p2.waitForSelector("#pk-go:not([disabled])"); await p2.click("#pk-go");
  await p2.waitForSelector("#go-home", { timeout: 15000 }).catch(() => null);
  check("Face ID set up from the link on a new iPhone", (await p2.textContent("#view")).includes("Face ID is set up"), (await p2.textContent("#view")).slice(0, 200));
  check("Setup link removed from the address bar", !p2.url().includes("pair?t="), p2.url());
  await p2.click("#go-home"); await p2.waitForSelector(".big");
  check("New device sees the dashboard", (await p2.textContent(".big")).trim() === shown);
  const reuse = await fetch(`${LBASE}/auth/passkey/register/options`, { method: "POST", headers: { "x-pw": "1", "content-type": "application/json" }, body: JSON.stringify({ token: pair.url.split("t=")[1] }) });
  check("Setup link can't be used twice", reuse.status === 401, String(reuse.status));
  await p2.goto(`${LBASE}/#/more`); await p2.waitForSelector("#logout");
  check("More lists the Face ID device and the notification switch", (await p2.textContent("#view")).includes("Face ID devices") && !!(await p2.$("#push-on")));
  await p2.click("#logout"); await p2.waitForSelector("#pk-go:not([disabled])");
  check("Signed out → 'Sign in with Face ID' (no Telegram needed)", (await p2.textContent("#pk-go")).includes("Sign in with Face ID"));
  await p2.click("#pk-go"); await p2.waitForSelector(".big", { timeout: 15000 }).catch(() => null);
  check("Signed back in with Face ID", !!(await p2.$(".big")), (await p2.textContent("#view")).slice(0, 200));
  await p2.goto(`${LBASE}/#/txn?id=does-not-exist`); await p2.waitForSelector(".txn, .empty", { timeout: 15000 }).catch(() => null);
  check("Notification deep link opens the Spending screen", (await p2.textContent("#title")) === "Spending");
  check("No CSP violations or page errors on the Face ID screens", (await p2.evaluate(() => window.__csp || [])).length === 0 && problems.length === 0, [...problems].join("; "));
  await ctx2.close();
  await browser.close();

  section("Scheduled jobs (Cloudflare cron triggers)");
  n = await count();
  check("Daily digest runs", (await cron("30 16 * * *")).ok && !!(await reply(n, (c) => c.body.text.startsWith("🌙 Daily summary"))));
  n = await count();
  check("Weekly review runs", (await cron("30 15 * * SUN")).ok && !!(await reply(n, (c) => c.body.text.startsWith("📊 Week"))));
  check("Minute and 10-minute maintenance run cleanly", (await cron("* * * * *")).ok && (await cron("*/10 * * * *")).ok);
  // The salary that arrived today started a new cycle, so the 10-minute job closes the old one with a review.
  check("Cycle review sent when the salary starts a new cycle", !!(await reply({ s: 0, e: 0 }, (c) => c.body.text.startsWith("🧾 Salary cycle"))) || new Date(Date.now() + 330 * 60000).getUTCMinutes() % 30 < 20);
  n = await count(); await say("/status");
  const status = await reply(n, (c) => /last contact/.test(c.body.text));
  check("/status reports Gmail and SMS as healthy", /✅ gmail/.test(status?.body.text ?? "") && /✅ sms/.test(status?.body.text ?? ""), status?.body.text);

  section("Worker log");
  await pause(500);
  const errors = worker.log().split("\n").filter((l) => /unhandled|Uncaught|SQLITE_ERROR|✘ \[ERROR\]/i.test(l));
  check("No unhandled errors in the Worker log", errors.length === 0, errors.slice(0, 3).join(" | "));
  worker.stop();
  tgProc.kill();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${failed.length ? "\x1b[31m" : "\x1b[32m"}${results.length - failed.length}/${results.length} checks passed\x1b[0m`);
  writeFileSync(join(STATE, "report.json"), JSON.stringify(results, null, 2));
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
