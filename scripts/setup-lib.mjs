// Pure helpers for scripts/setup.mjs (unit-tested in test/setup.test.ts).

/** database_id from `wrangler d1 create` output (TOML or JSON style). */
export function parseD1CreateId(out) {
  const m = /database_id["\s]*[:=]\s*"([0-9a-f-]{36})"/i.exec(out);
  return m ? m[1] : null;
}

/** database id for `name` from `wrangler d1 list --json`. */
export function findD1Id(jsonText, name) {
  try {
    const rows = JSON.parse(jsonText);
    const r = Array.isArray(rows) ? rows.find((x) => x.name === name) : null;
    return r ? (r.uuid ?? r.database_id ?? null) : null;
  } catch { return null; }
}

/** Writes the database id into wrangler.toml's [[d1_databases]] block. */
export function setDatabaseId(toml, id) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error(`Not a D1 database id: ${id}`);
  if (!/database_id\s*=\s*"[^"]*"/.test(toml)) throw new Error("wrangler.toml has no database_id line");
  return toml.replace(/database_id\s*=\s*"[^"]*"/, `database_id = "${id}"`);
}

export const hasRealDatabaseId = (toml) => /database_id\s*=\s*"[0-9a-f-]{36}"/i.test(toml);

/** https://<name>.<subdomain>.workers.dev from `wrangler deploy` output. */
export function parseWorkerUrl(out) {
  const m = /https:\/\/[a-z0-9.-]+\.workers\.dev\b/i.exec(out);
  return m ? m[0] : null;
}

/** Secret names from `wrangler secret list` (JSON array). */
export function parseSecretNames(jsonText) {
  try {
    const rows = JSON.parse(jsonText);
    return Array.isArray(rows) ? rows.map((r) => r.name).filter(Boolean) : [];
  } catch { return []; }
}

const sqlString = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** INSERT OR REPLACE statements for the settings table (values stored as JSON, like the app does). */
export function settingsSql(settings) {
  const rows = Object.entries(settings).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0));
  if (!rows.length) return null;
  return rows.map(([k, v]) => {
    if (!/^[A-Za-z]+$/.test(k)) throw new Error(`Bad setting key ${k}`);
    return `INSERT OR REPLACE INTO settings (key, value) VALUES (${sqlString(k)}, ${sqlString(JSON.stringify(v))});`;
  }).join(" ");
}

/** "1,50,000" / "150000" / "1.5L" / "3 lakh" → paise; null if empty/invalid. */
export function rupeesInput(s) {
  const m = /^\s*₹?\s*([\d,]*\.?\d+)\s*(k|l|lakh|lakhs)?\s*$/i.exec(String(s ?? ""));
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, "")) * (m[2] ? (/^k/i.test(m[2]) ? 1e3 : 1e5) : 1);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
}

/** Comma-separated names → trimmed uppercase list (banks print names in capitals). */
export const namesInput = (s) => String(s ?? "").split(",").map((x) => x.trim().toUpperCase()).filter((x) => x.length >= 2);

/** The first private chat that messaged the bot, from a getUpdates result. */
export function chatFromUpdates(result) {
  for (const u of result ?? []) {
    const chat = u.message?.chat ?? u.edited_message?.chat;
    if (chat && chat.type === "private") return { id: String(chat.id), name: chat.first_name ?? chat.username ?? "" };
  }
  return null;
}
