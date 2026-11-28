#!/usr/bin/env node
// Paisa Watch guided setup: `npm run setup` (safe to re-run). `npm run setup -- --check` only verifies.
// It never writes secrets to disk; generated values are shown once for your password manager.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import {
  chatFromUpdates, findD1Id, hasRealDatabaseId, namesInput, parseD1CreateId, parseSecretNames, parseWorkerUrl, rupeesInput,
  setDatabaseId, settingsSql,
} from "./setup-lib.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const TOML = `${ROOT}wrangler.toml`;
const LOCAL = `${ROOT}.paisa-watch.local.json`; // non-secret: worker URL, bot username
const DB = "paisa-watch";
const args = new Set(process.argv.slice(2));
const bold = (s) => `\x1b[1m${s}\x1b[0m`, green = (s) => `\x1b[32m${s}\x1b[0m`, red = (s) => `\x1b[31m${s}\x1b[0m`, dim = (s) => `\x1b[2m${s}\x1b[0m`;
const step = (n, s) => console.log(`\n${bold(`${n}.`)} ${bold(s)}`);
const fail = (s) => { console.error(red(`\n✖ ${s}`)); process.exit(1); };

function wrangler(argv, { input, inherit } = {}) {
  const r = spawnSync("npx", ["wrangler", ...argv], { cwd: ROOT, input, encoding: "utf8", stdio: inherit ? "inherit" : ["pipe", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
const ask = (q, def) => new Promise((res) => rl.question(`${q}${def !== undefined ? dim(` [${def}]`) : ""}: `, (a) => res(a.trim() || (def ?? ""))));
/** Prompt without echoing what's typed (for the bot token). */
function askHidden(q) {
  return new Promise((res) => {
    const write = rl._writeToOutput;
    rl._writeToOutput = (s) => { if (s.includes(q)) write.call(rl, s); };
    rl.question(`${q}: `, (a) => { rl._writeToOutput = write; process.stdout.write("\n"); res(a.trim()); });
  });
}
const tg = async (token, method, body) => {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  return r.json();
};
const local = () => (existsSync(LOCAL) ? JSON.parse(readFileSync(LOCAL, "utf8")) : {});
const saveLocal = (o) => writeFileSync(LOCAL, JSON.stringify({ ...local(), ...o }, null, 2) + "\n");

async function check() {
  const { url } = local();
  if (!url) fail("No deployment recorded yet — run `npm run setup` first.");
  let ok = true;
  const line = (good, msg) => { console.log(`${good ? green("✔") : red("✖")} ${msg}`); ok &&= good; };
  const health = await fetch(`${url}/v1/health`).then((r) => r.json()).catch(() => null);
  line(health?.ok === true, `Worker reachable at ${url}`);
  const unauth = await fetch(`${url}/v1/ingest/sms`, { method: "POST", body: "{}" }).then((r) => r.status).catch(() => 0);
  line(unauth === 401, "SMS endpoint rejects requests without the token");
  const api = await fetch(`${url}/api/summary`).then((r) => r.status).catch(() => 0);
  line(api === 401, "Dashboard API requires sign-in");
  const page = await fetch(`${url}/`).catch(() => null);
  line(!!page?.headers.get("content-security-policy")?.includes("script-src 'self'"), "Dashboard served with a strict security policy");
  const secrets = parseSecretNames(wrangler(["secret", "list"]).out);
  for (const s of ["SMS_INGEST_TOKEN", "GMAIL_HMAC_SECRET", "API_TOKEN", "TELEGRAM_WEBHOOK_SECRET", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"]) line(secrets.includes(s), `secret ${s} set`);
  console.log(`\nThen in Telegram send ${bold("/status")} to your bot: Gmail should be ✅ once the Apps Script poller runs.`);
  rl.close();
  process.exit(ok ? 0 : 1);
}

async function main() {
  if (args.has("--check")) return check();
  console.log(bold("Paisa Watch setup") + dim(" — about 10 minutes. Safe to re-run; existing secrets are kept unless you pass --rotate."));

  step(1, "Cloudflare login");
  const who = wrangler(["whoami"]);
  if (!who.ok || /not authenticated|You are not logged in/i.test(who.out)) {
    console.log("Opening the Cloudflare login in your browser…");
    if (!wrangler(["login"], { inherit: true }).ok) fail("Cloudflare login failed.");
  }
  console.log(green("✔ logged in"));

  step(2, "Database (Cloudflare D1)");
  let toml = readFileSync(TOML, "utf8");
  if (!hasRealDatabaseId(toml)) {
    const created = wrangler(["d1", "create", DB]);
    let id = parseD1CreateId(created.out);
    if (!id) id = findD1Id(wrangler(["d1", "list", "--json"]).out, DB); // already exists
    if (!id) fail(`Couldn't create or find the D1 database:\n${created.out}`);
    toml = setDatabaseId(toml, id);
    writeFileSync(TOML, toml);
    console.log(green(`✔ database ${id} (written to wrangler.toml)`));
  } else console.log(green("✔ database already configured"));
  console.log("Applying migrations…");
  if (!wrangler(["d1", "migrations", "apply", DB, "--remote"], { inherit: true }).ok) fail("Migrations failed (see above).");

  // Deploy before setting secrets: `secret put` on a Worker that doesn't exist yet asks questions interactively.
  // Until its secrets exist the Worker simply refuses every authenticated request.
  step(3, "Deploy");
  if (spawnSync("node", ["scripts/build-web.mjs"], { cwd: ROOT, stdio: "inherit" }).status !== 0) fail("Couldn't build the dashboard files.");
  const dep = wrangler(["deploy"]);
  const url = parseWorkerUrl(dep.out);
  if (!dep.ok || !url) fail(`Deploy failed:\n${dep.out}`);
  saveLocal({ url });
  console.log(green(`✔ live at ${url}`));

  step(4, "Secrets");
  const have = new Set(parseSecretNames(wrangler(["secret", "list"]).out));
  const generated = {};
  for (const name of ["SMS_INGEST_TOKEN", "GMAIL_HMAC_SECRET", "API_TOKEN", "TELEGRAM_WEBHOOK_SECRET"]) {
    if (have.has(name) && !args.has("--rotate")) { console.log(dim(`• ${name} already set (kept)`)); continue; }
    const value = randomBytes(32).toString("hex");
    if (!wrangler(["secret", "put", name], { input: value }).ok) fail(`Couldn't save ${name}.`);
    generated[name] = value;
    console.log(green(`✔ ${name} generated`));
  }

  step(5, "Telegram bot");
  let botToken = "", chatId = null;
  if (have.has("TELEGRAM_BOT_TOKEN") && !args.has("--telegram")) {
    console.log(dim("• bot already configured (re-run with --telegram to change it)"));
  } else {
    console.log(`In Telegram, open ${bold("@BotFather")} → /newbot → pick a name → copy the token it gives you.`);
    botToken = await askHidden("Paste the bot token (hidden)");
    const me = await tg(botToken, "getMe").catch(() => null);
    if (!me?.ok) fail("Telegram didn't accept that token.");
    await tg(botToken, "deleteWebhook");
    console.log(`Now open ${bold(`https://t.me/${me.result.username}`)} and send it any message (e.g. hi). Waiting up to 3 minutes…`);
    let chat = null, offset = 0;
    for (let i = 0; i < 7 && !chat; i++) {
      const u = await tg(botToken, "getUpdates", { timeout: 25, offset });
      if (u.ok && u.result.length) { chat = chatFromUpdates(u.result); offset = u.result.at(-1).update_id + 1; }
    }
    if (!chat) fail("No message arrived. Re-run `npm run setup -- --telegram` and message the bot when asked.");
    console.log(green(`✔ found your chat${chat.name ? ` (${chat.name})` : ""}`));
    chatId = chat.id;
    if (!wrangler(["secret", "put", "TELEGRAM_BOT_TOKEN"], { input: botToken }).ok) fail("Couldn't save TELEGRAM_BOT_TOKEN.");
    if (!wrangler(["secret", "put", "TELEGRAM_CHAT_ID"], { input: chat.id }).ok) fail("Couldn't save TELEGRAM_CHAT_ID.");
    saveLocal({ bot: me.result.username });
  }
  // The webhook must carry the current webhook secret; if it was just (re)generated we have it, otherwise keep Telegram's setting.
  if (botToken && !generated.TELEGRAM_WEBHOOK_SECRET && have.has("TELEGRAM_WEBHOOK_SECRET")) {
    const v = randomBytes(32).toString("hex");
    if (!wrangler(["secret", "put", "TELEGRAM_WEBHOOK_SECRET"], { input: v }).ok) fail("Couldn't save TELEGRAM_WEBHOOK_SECRET.");
    generated.TELEGRAM_WEBHOOK_SECRET = v;
  }
  if (generated.TELEGRAM_WEBHOOK_SECRET) {
    if (!botToken) botToken = await askHidden("The webhook secret changed — paste your bot token again to update Telegram (hidden)");
    const hook = await tg(botToken, "setWebhook", { url: `${url}/v1/telegram`, secret_token: generated.TELEGRAM_WEBHOOK_SECRET, allowed_updates: ["message", "callback_query"] });
    if (!hook.ok) fail(`Telegram setWebhook failed: ${hook.description}`);
    if (chatId) await tg(botToken, "sendMessage", { chat_id: chatId, text: "✅ Paisa Watch is connected. Try /status, /left or /dashboard." }).catch(() => null);
    console.log(green("✔ Telegram connected — send /status to your bot"));
  }

  step(6, "Your plan (Enter to skip any)");
  const s = {};
  const limit = rupeesInput(await ask("Spending plan per salary cycle in ₹ (bills + everyday)", "150000")); if (limit) s.cycleLimitPaise = limit;
  const salary = rupeesInput(await ask("Usual monthly take-home in ₹", "300000")); if (salary) s.expectedSalaryPaise = salary;
  const day = Number(await ask("Day of month salary usually arrives", "29")); if (day >= 1 && day <= 31) s.salaryDay = day;
  s.ownNames = namesInput(await ask("Your name as banks print it (comma-separated variants, e.g. PRIYANSH JAIN, PRIYANSH J)"));
  s.employerPatterns = namesInput(await ask("Employer name as it appears on the salary credit"));
  s.rentPatterns = namesInput(await ask("Landlord / rent payee name"));
  const sql = settingsSql(s);
  if (sql && !wrangler(["d1", "execute", DB, "--remote", "--command", sql]).ok) fail("Couldn't save settings.");
  console.log(green("✔ plan saved") + dim(" (change any time: /limit, /bill, /cap, or the dashboard's Plan tab)"));

  step(7, "Done — values to copy (shown once; keep them in your password manager)");
  console.log(`Worker URL:            ${bold(url)}`);
  if (generated.SMS_INGEST_TOKEN) console.log(`iPhone Shortcut token: ${bold(`Bearer ${generated.SMS_INGEST_TOKEN}`)}  → docs/IOS_SHORTCUTS.md step 5`);
  if (generated.GMAIL_HMAC_SECRET) console.log(`Apps Script secret:    ${bold(generated.GMAIL_HMAC_SECRET)}  → docs/SETUP.md step 4 (Script property GMAIL_HMAC_SECRET)`);
  if (generated.API_TOKEN) console.log(`API token (scripts):   ${bold(generated.API_TOKEN)}`);
  if (!generated.SMS_INGEST_TOKEN || !generated.GMAIL_HMAC_SECRET) console.log(dim("Kept secrets aren't shown (they can't be read back). Lost one? `npm run setup -- --rotate`, then update the Shortcut / Apps Script."));
  console.log(`\nNext: 1) Apps Script Gmail poller (docs/SETUP.md §4)  2) iPhone Shortcuts (docs/IOS_SHORTCUTS.md)  3) send ${bold("/dashboard")} to the bot.`);
  console.log(`Verify anytime: ${bold("npm run setup -- --check")}`);
  rl.close();
}

main().catch((e) => fail(e.message));
