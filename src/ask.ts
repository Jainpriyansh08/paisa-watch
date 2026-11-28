import { cycleSummary, OUTFLOW_SQL } from "./budget";
import type { Config } from "./config";
import { resolveCycle } from "./cycle";
import type { Db } from "./db";
import { formatPaise, ordinal } from "./money";
import { activeObligations } from "./obligations";
import { affordText, parseAmountInput } from "./reviews";
import { addDays, daysInMonth } from "./time";

/**
 * Plain-English questions in Telegram, answered by deterministic rules over the ledger.
 * No language model: if a question isn't understood, the bot says so and shows examples —
 * it never guesses an amount.
 */

export type Period = "today" | "yesterday" | "week" | "last_week" | "month" | "last_month" | "cycle" | "last_cycle" | { month: number };

export type Intent =
  | { kind: "spent_on"; subject: string | null; period: Period }
  | { kind: "afford"; amountPaise: number; subject: string | null }
  | { kind: "above"; amountPaise: number; period: Period }
  | { kind: "subscriptions" }
  | { kind: "daily" }
  | { kind: "overspend"; period: Period }
  | { kind: "why"; subject: string }
  | { kind: "saved"; period: Period }
  | { kind: "card"; period: Period }
  | { kind: "unknown" };

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

function periodOf(t: string, fallback: Period): Period {
  if (/\btoday\b/.test(t)) return "today";
  if (/\byesterday\b/.test(t)) return "yesterday";
  if (/\blast week\b/.test(t)) return "last_week";
  if (/\b(this|past) week\b|\bweek\b/.test(t)) return "week";
  if (/\blast (salary )?cycle\b|\bprevious cycle\b/.test(t)) return "last_cycle";
  if (/\b(this )?(salary )?cycle\b|\bsince (my )?(last )?salary\b|\btill salary\b/.test(t)) return "cycle";
  if (/\blast month\b/.test(t)) return "last_month";
  if (/\bthis month\b|\bmonth\b/.test(t)) return "month";
  const m = MONTHS.findIndex((name) => new RegExp(`\\b(in )?${name.slice(0, 3)}(${name.slice(3)})?\\b`).test(t));
  if (m >= 0) return { month: m + 1 };
  return fallback;
}

/** Strips period and filler words so "on Swiggy this month?" → "swiggy". */
function cleanSubject(s: string): string | null {
  const out = s.toLowerCase()
    .replace(/\b(today|yesterday|this|last|past|previous|week|month|salary|cycle|since|my|till|in|so far|the|total|overall|all)\b/g, " ")
    .replace(new RegExp(`\\b(${MONTHS.map((m) => `${m.slice(0, 3)}(?:${m.slice(3)})?`).join("|")})\\b`, "g"), " ")
    .replace(/[?.!,]/g, " ").replace(/\s+/g, " ").trim();
  return out.length >= 2 ? out : null;
}

export function parseQuestion(raw: string): Intent {
  const t = raw.toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, " ").trim();
  let m: RegExpExecArray | null;

  if ((m = /\bwhy (?:is|was|did)\b(.+?)\b(?:categori[sz]ed|marked|counted|put|in|as)\b/.exec(t))) {
    const subject = cleanSubject(m[1]!.replace(/\b(it|this|that|transaction|payment)\b/g, ""));
    if (subject) return { kind: "why", subject };
  }
  if ((m = /\b(?:can|could|should) i (?:afford|buy|spend)\b(.*)/.exec(t))) {
    const rest = m[1]!;
    const amt = /(₹?\s*[\d,]*\.?\d+(?:\s*(?:k|l|lakh|lakhs|thousand)\b)?)/.exec(rest);
    const paise = amt ? parseAmountInput(amt[1]!) : null;
    if (paise) {
      const subject = /\b(?:on|for)\s+(.+)$/.exec(rest.replace(amt![1]!, ""))?.[1];
      return { kind: "afford", amountPaise: paise, subject: subject ? cleanSubject(subject) : null };
    }
  }
  if ((m = /\b(?:above|over|more than|greater than|bigger than|>)\s*(₹?\s*[\d,]*\.?\d+(?:\s*(?:k|l|lakh|thousand)\b)?)/.exec(t))
      && /\b(transactions?|payments?|spends?|purchases?|show|list|which|what)\b/.test(t)) {
    const paise = parseAmountInput(m[1]!);
    if (paise) return { kind: "above", amountPaise: paise, period: periodOf(t, "cycle") };
  }
  if (/\bsubscriptions?\b/.test(t)) return { kind: "subscriptions" };
  if (/\b(daily|per day|a day|each day)\b/.test(t) && /\b(spend|budget|allowance|left|can)\b/.test(t)) return { kind: "daily" };
  if (/\buntil salary\b|\btill salary\b/.test(t) && /\bspend\b/.test(t)) return { kind: "daily" };
  if (/\bover ?spen[dt]\b|\bover budget\b|\bover (my )?(cap|limit)s?\b/.test(t)) return { kind: "overspend", period: periodOf(t, "cycle") };
  if (/\b(save|saved|saving|savings|kept)\b/.test(t)) return { kind: "saved", period: periodOf(t, "cycle") };
  if (/\bcredit ?card\b|\bon (my )?card\b/.test(t) && /\b(spen[dt]|much|total)\b/.test(t)) return { kind: "card", period: periodOf(t, "cycle") };
  if ((m = /\b(?:how much|what)\b.*?\b(?:spen[dt]|spending|paid|pay|gone|went)\b(?:\s+(?:on|at|for|to|in)\s+(.+))?/.exec(t))
      || (m = /\b(?:spen[dt]|spending)\b(?:\s+(?:on|at|for|to)\s+(.+))?/.exec(t))
      || (m = /\bhow much\b.*?\b(?:on|at|for)\s+(.+)/.exec(t))) {
    return { kind: "spent_on", subject: m[1] ? cleanSubject(m[1]) : null, period: periodOf(t, "cycle") };
  }
  return { kind: "unknown" };
}

export async function periodRange(db: Db, cfg: Config, today: string, p: Period): Promise<{ start: string; end: string; label: string }> {
  const y = Number(today.slice(0, 4)), mo = Number(today.slice(5, 7));
  const dow = (new Date(today + "T00:00:00Z").getUTCDay() + 6) % 7; // Monday = 0
  const ym = (yy: number, mm: number) => `${yy}-${String(mm).padStart(2, "0")}`;
  if (p === "today") return { start: today, end: today, label: "today" };
  if (p === "yesterday") { const d = addDays(today, -1); return { start: d, end: d, label: "yesterday" }; }
  if (p === "week") return { start: addDays(today, -dow), end: today, label: "this week" };
  if (p === "last_week") return { start: addDays(today, -dow - 7), end: addDays(today, -dow - 1), label: "last week" };
  if (p === "month") return { start: `${ym(y, mo)}-01`, end: today, label: "this month" };
  if (p === "last_month") {
    const ly = mo === 1 ? y - 1 : y, lm = mo === 1 ? 12 : mo - 1;
    return { start: `${ym(ly, lm)}-01`, end: `${ym(ly, lm)}-${daysInMonth(ly, lm)}`, label: "last month" };
  }
  if (p === "cycle" || p === "last_cycle") {
    const cur = await resolveCycle(db, cfg, today);
    const c = p === "cycle" ? cur : await resolveCycle(db, cfg, addDays(cur.start, -1));
    return { start: c.start, end: p === "cycle" ? today : c.end, label: p === "cycle" ? `this cycle (since ${c.start.slice(8)} ${MONTHS[Number(c.start.slice(5, 7)) - 1]!.slice(0, 3)})` : `last cycle (${c.label})` };
  }
  const yy = p.month > mo ? y - 1 : y; // "in December" asked in January means last December
  const end = `${ym(yy, p.month)}-${daysInMonth(yy, p.month)}`;
  return { start: `${ym(yy, p.month)}-01`, end: end > today ? today : end, label: `${MONTHS[p.month - 1]![0]!.toUpperCase()}${MONTHS[p.month - 1]!.slice(1)} ${yy}` };
}

const HELP = [
  "I can answer questions like:",
  "• How much did I spend on Swiggy this month?",
  "• How much have I spent this week?",
  "• Can I afford 5000 on shopping?",
  "• Show payments above 3000",
  "• What subscriptions do I have?",
  "• How much can I spend per day until salary?",
  "• Where did I overspend this cycle?",
  "• How much did I save last cycle?",
  "• How much on my credit card?",
  "• Why is Starbucks categorised as Coffee?",
].join("\n");

export async function answerQuestion(db: Db, cfg: Config, today: string, text: string): Promise<string> {
  const q = parseQuestion(text);
  switch (q.kind) {
    case "spent_on": {
      const r = await periodRange(db, cfg, today, q.period);
      const like = q.subject ? `%${q.subject.toUpperCase().replace(/[%_]/g, "")}%` : null;
      const row = await db.first<{ s: number | null; n: number; cats: string | null; merchants: string | null }>(
        `SELECT SUM(${OUTFLOW_SQL}) AS s, SUM(CASE WHEN direction='debit' AND kind IN ('expense','debt_payment') THEN 1 ELSE 0 END) AS n,
                GROUP_CONCAT(DISTINCT category) AS cats, GROUP_CONCAT(DISTINCT merchant) AS merchants
           FROM transactions WHERE status != 'void' AND txn_date BETWEEN ? AND ?
            ${like ? "AND (upper(COALESCE(merchant,'')) LIKE ? OR upper(category) LIKE ?)" : ""}`,
        r.start, r.end, ...(like ? [like, like] : []));
      const total = row?.s ?? 0;
      if (q.subject && !row?.n && !total) return `No spending matching “${q.subject}” ${r.label}.`;
      const what = q.subject ? ` on ${q.subject}` : "";
      const via = q.subject && row?.merchants ? `\nMatched: ${row.merchants.split(",").slice(0, 5).join(", ")}${row.merchants.split(",").length > 5 ? "…" : ""}` : "";
      return `${formatPaise(total)} spent${what} ${r.label} (${row?.n ?? 0} payment${row?.n === 1 ? "" : "s"}, net of refunds).${via}`;
    }
    case "afford": return (await affordText(db, cfg, today, q.amountPaise, q.subject)).text;
    case "above": {
      const r = await periodRange(db, cfg, today, q.period);
      const rows = await db.all<{ amount_paise: number; merchant: string | null; txn_date: string; category: string }>(
        `SELECT amount_paise, merchant, txn_date, category FROM transactions WHERE status != 'void' AND direction = 'debit'
           AND kind IN ('expense','debt_payment') AND amount_paise > ? AND txn_date BETWEEN ? AND ? ORDER BY amount_paise DESC LIMIT 15`,
        q.amountPaise, r.start, r.end);
      if (!rows.length) return `No payments above ${formatPaise(q.amountPaise)} ${r.label}.`;
      return [`Payments above ${formatPaise(q.amountPaise)} ${r.label}:`, ...rows.map((x) => `• ${x.txn_date.slice(8)}/${x.txn_date.slice(5, 7)} ${formatPaise(x.amount_paise)} ${x.merchant ?? "?"} (${x.category})`),
        rows.length === 15 ? "(showing the largest 15)" : ""].filter(Boolean).join("\n");
    }
    case "subscriptions": {
      const tracked = (await activeObligations(db)).filter((o) => o.kind === "subscription");
      const seen = await db.all<{ merchant: string; paise: number; last: string }>(
        `SELECT merchant, MAX(amount_paise) AS paise, MAX(txn_date) AS last FROM transactions WHERE category = 'Subscriptions'
           AND status != 'void' AND direction = 'debit' AND txn_date >= ? GROUP BY upper(merchant) ORDER BY paise DESC`, addDays(today, -62));
      if (!tracked.length && !seen.length) return "No subscriptions found in the last two months.";
      const lines = ["Subscriptions:"];
      for (const t of tracked) lines.push(`• ${t.name}: ${formatPaise(t.amount_paise)}${t.due_day ? ` around the ${ordinal(t.due_day)}` : ""} (tracked)`);
      for (const s of seen.filter((x) => !tracked.some((t) => x.merchant.toUpperCase().includes(t.pattern.toUpperCase())))) {
        lines.push(`• ${s.merchant}: ${formatPaise(s.paise)}, last ${s.last} (not tracked — /bill ${s.merchant} ${s.paise / 100})`);
      }
      const monthly = tracked.reduce((a, t) => a + t.amount_paise, 0) + seen.filter((x) => !tracked.some((t) => x.merchant.toUpperCase().includes(t.pattern.toUpperCase()))).reduce((a, s) => a + s.paise, 0);
      lines.push(`≈ ${formatPaise(monthly)} a month`);
      return lines.join("\n");
    }
    case "daily": {
      const s = await cycleSummary(db, cfg, today);
      return s.safeToSpendPaise >= 0
        ? `~${formatPaise(s.dailyAllowancePaise)} a day for ${s.daysLeft} day(s) until the cycle ends on ${s.cycle.end} (safe to spend ${formatPaise(s.safeToSpendPaise)}${s.unpaidBillsPaise ? `, after ${formatPaise(s.unpaidBillsPaise)} of bills still due` : ""}).`
        : `Nothing safe to spend: you're ${formatPaise(-s.safeToSpendPaise)} short of covering your plan and the bills still due.`;
    }
    case "overspend": {
      const r = await periodRange(db, cfg, today, q.period);
      const s = await cycleSummary(db, cfg, today);
      const over = s.caps.filter((c) => c.spentPaise > c.limitPaise);
      const cats = await db.all<{ category: string; paise: number; n: number }>(
        `SELECT category, SUM(${OUTFLOW_SQL}) AS paise, COUNT(*) AS n FROM transactions WHERE status != 'void' AND bucket IN ('wants','uncategorised')
           AND txn_date BETWEEN ? AND ? GROUP BY category HAVING paise > 0 ORDER BY paise DESC LIMIT 3`, r.start, r.end);
      const lines: string[] = [];
      if (s.outflowPaise > s.limitPaise) lines.push(`Over plan by ${formatPaise(s.outflowPaise - s.limitPaise)} this cycle.`);
      if (over.length) lines.push("Over cap:", ...over.map((c) => `• ${c.category}: ${formatPaise(c.spentPaise)} / ${formatPaise(c.limitPaise)} (+${formatPaise(c.spentPaise - c.limitPaise)})`));
      if (cats.length) lines.push(`Biggest discretionary spending ${r.label}:`, ...cats.map((c) => `• ${c.category}: ${formatPaise(c.paise)} (${c.n})`));
      return lines.length ? lines.join("\n") : `Nothing over plan or caps ${r.label}. 👍`;
    }
    case "saved": {
      const r = await periodRange(db, cfg, today, q.period);
      const row = await db.first<{ income: number | null; out: number | null; inv: number | null }>(
        `SELECT SUM(CASE WHEN kind='income' THEN amount_paise END) AS income, SUM(${OUTFLOW_SQL}) AS out,
                SUM(CASE WHEN kind='investment' AND direction='debit' THEN amount_paise END) AS inv
           FROM transactions WHERE status != 'void' AND txn_date BETWEEN ? AND ?`, r.start, r.end);
      if (!row?.income) return `No income recorded ${r.label}, so I can't work out savings. Spent ${formatPaise(row?.out ?? 0)}.`;
      const kept = row.income - (row.out ?? 0);
      return `${r.label}: income ${formatPaise(row.income)}, spent ${formatPaise(row.out ?? 0)} → kept ${formatPaise(kept)} (${Math.round((kept / row.income) * 100)}%)${row.inv ? `, of which ${formatPaise(row.inv)} invested` : ""}.`;
    }
    case "card": {
      const r = await periodRange(db, cfg, today, q.period);
      const rows = await db.all<{ account_id: string; paise: number | null; n: number }>(
        `SELECT t.account_id, SUM(${OUTFLOW_SQL.replace(/amount_paise/g, "t.amount_paise").replace(/\bkind\b/g, "t.kind").replace(/\bdirection\b/g, "t.direction")}) AS paise, COUNT(*) AS n
           FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.kind = 'credit_card' AND t.status != 'void'
            AND t.txn_date BETWEEN ? AND ? GROUP BY t.account_id`, r.start, r.end);
      if (!rows.length) return `No credit-card spending ${r.label}.`;
      const total = rows.reduce((a, x) => a + (x.paise ?? 0), 0);
      return [`Credit cards ${r.label}: ${formatPaise(total)}`, ...rows.map((x) => `• card …${x.account_id.slice(-4)}: ${formatPaise(x.paise ?? 0)} (${x.n})`),
        "Card purchases count as spending when made; paying the bill later isn't counted again."].join("\n");
    }
    case "why": {
      const like = `%${q.subject.toUpperCase().replace(/[%_]/g, "")}%`;
      const t = await db.first<{ merchant: string | null; category: string; bucket: string; category_source: string; kind: string; txn_date: string; amount_paise: number }>(
        `SELECT merchant, category, bucket, category_source, kind, txn_date, amount_paise FROM transactions
          WHERE status != 'void' AND upper(COALESCE(merchant,'')) LIKE ? ORDER BY txn_date DESC, first_seen_at DESC LIMIT 1`, like);
      if (!t) return `I couldn't find a payment matching “${q.subject}”.`;
      const reason: Record<string, string> = {
        user: "you set it yourself", user_rule: "one of your “always” rules matches this payee", correction: "you corrected it",
        seed_rule: "a built-in rule matches the payee name", config: "it matches a name in your settings (rent/employer)",
        kind_default: `it's a ${t.kind.replace("_", " ")}, which always goes to this category`, salary_heuristic: "it's a large credit into savings, treated as salary",
        pairing: "it was matched with the other leg of a transfer between your accounts", default: "nothing matched it, so it's uncategorised",
      };
      return `${t.merchant ?? "That payment"} (${formatPaise(t.amount_paise)} on ${t.txn_date}) is ${t.category} because ${reason[t.category_source] ?? t.category_source}.\nChange it from the alert's ✏️ button or the dashboard; tick “always” to make it stick.`;
    }
    default: return `I didn't understand that.\n\n${HELP}`;
  }
}
