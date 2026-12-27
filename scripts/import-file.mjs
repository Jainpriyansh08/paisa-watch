#!/usr/bin/env node
// Imports a statement file from the command line: `npm run import -- <file> --account <id> [--name "<label>"] [--yes]`
// Files: CSV/TSV/XLSX the dashboard's Import screen also accepts (Date, Description, Reference, Debit, Credit…).
// Name a Google Pay export "Google Pay …" so it is treated as a partial statement.
// Without --yes it only previews. The API token is created on first use, saved to Cloudflare and to
// .paisa-watch.api.local.txt (git-ignored), and never printed.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const fail = (m) => { console.error(`\n✖ ${m}`); process.exit(1); };
const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const file = args.find((a, i) => !a.startsWith("--") && !["--account", "--name"].includes(args[i - 1]));
const account = opt("--account");
if (!file || !account) fail("Usage: npm run import -- <file> --account <id, e.g. sbi_sb_9967> [--name \"label\"] [--yes]");

const local = existsSync(`${ROOT}.paisa-watch.local.json`) ? JSON.parse(readFileSync(`${ROOT}.paisa-watch.local.json`, "utf8")) : {};
if (!local.url) fail("No deployment recorded — run `npm run setup` first.");
const TOKEN_FILE = `${ROOT}.paisa-watch.api.local.txt`;
if (!existsSync(TOKEN_FILE)) {
  const t = randomBytes(32).toString("hex");
  const put = spawnSync("npx", ["wrangler", "secret", "put", "API_TOKEN"], { cwd: ROOT, encoding: "utf8", input: t, env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  if (put.status !== 0) fail(`Couldn't save API_TOKEN to Cloudflare:\n${put.stdout}${put.stderr}`);
  writeFileSync(TOKEN_FILE, t, { mode: 0o600 });
  console.log("✔ new API token saved to Cloudflare and .paisa-watch.api.local.txt (not printed); waiting for it to take effect…");
  await new Promise((r) => setTimeout(r, 15000));
}
const token = readFileSync(TOKEN_FILE, "utf8").trim();
const call = async (path, body) => {
  for (let i = 0; i < 5; i++) {
    const res = await fetch(`${local.url}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body });
    if (res.status === 401 && i < 4) { await new Promise((r) => setTimeout(r, 5000)); continue; }
    const j = await res.json().catch(() => ({}));
    if (!res.ok) fail(`${path} → HTTP ${res.status} ${JSON.stringify(j)}`);
    return j;
  }
};

const name = opt("--name") ?? basename(file);
const r = await call(`/v1/import?${new URLSearchParams({ filename: name, account })}`, readFileSync(file));
if (r.status !== "preview") fail(`Not imported: ${JSON.stringify(r)}`);
const s = r.summary;
console.log(`${name} → ${account}: ${s.totalRows} rows ${s.period?.start ?? "?"}…${s.period?.end ?? "?"} · already imported ${s.alreadyImported} · match existing ${s.matched} · new ${s.newRows} · to review ${s.review}${s.errors.length ? ` · ${s.errors.length} unreadable` : ""}`);
if (!args.includes("--yes")) { await call(`/v1/import/${r.jobId}/cancel`); console.log("(preview only — add --yes to import)"); process.exit(0); }
for (let i = 0; i < 2000; i++) {
  const c = await call(`/v1/import/${r.jobId}/commit`);
  if (c.ok && c.done) { const k = c.summary.committed; console.log(`✔ imported: ${k.created} added · ${k.linked} matched to existing · ${k.review} to review`); process.exit(0); }
  if (!c.ok) fail(c.error ?? "import stopped");
  if (c.remaining === null) await new Promise((res) => setTimeout(res, 3000));
  else if (i % 10 === 0) process.stdout.write(`  ${c.remaining} left…\n`);
}
fail("import did not finish; it continues in the background — check the dashboard");
