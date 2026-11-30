import { cycleSummary, outflowBetween, OUTFLOW_SQL, type CycleSummary } from "./budget";
import type { Config } from "./config";
import { resolveCycle } from "./cycle";
import type { Db } from "./db";
import { formatPaise } from "./money";
import { activeObligations } from "./obligations";
import { goalProgress } from "./goals";
import { addDays } from "./time";

const pct = (a: number, b: number) => (b ? Math.round(((a - b) / b) * 100) : 0);
const roundDown = (paise: number, step: number) => Math.max(0, Math.floor(paise / step) * step);
const day = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });

/** "5000", "5,000", "₹5k", "1.5L", "2 lakh" → paise. Null if not a positive amount. */
export function parseAmountInput(s: string): number | null {
  const m = /^\s*(?:₹|rs\.?|inr)?\s*([\d,]*\.?\d+)\s*(k|thousand|l|lac|lakh|lakhs)?\s*$/i.exec(s);
  if (!m) return null;
  const n = Number(m[1]!.replace(/,/g, ""));
  if (!Number.isFinite(n) || n <= 0) return null;
  const mult = !m[2] ? 1 : /^k|thousand/i.test(m[2]) ? 1_000 : 1_00_000;
  return Math.round(n * mult * 100);
}

async function categoryTotals(db: Db, start: string, end: string) {
  return db.all<{ bucket: string; category: string; paise: number; count: number }>(
    `SELECT bucket, category, SUM(${OUTFLOW_SQL}) AS paise, COUNT(*) AS count FROM transactions
      WHERE status != 'void' AND txn_date BETWEEN ? AND ? GROUP BY bucket, category HAVING paise > 0 ORDER BY paise DESC`, start, end);
}

async function topMerchants(db: Db, start: string, end: string, n: number) {
  return db.all<{ merchant: string; paise: number; count: number }>(
    `SELECT COALESCE(merchant, 'unknown') AS merchant, SUM(amount_paise) AS paise, COUNT(*) AS count FROM transactions
      WHERE status != 'void' AND direction = 'debit' AND kind IN ('expense','debt_payment') AND txn_date BETWEEN ? AND ?
      GROUP BY upper(COALESCE(merchant, 'unknown')) ORDER BY paise DESC LIMIT ?`, start, end, n);
}

export interface Action { text: string; impactPaise: number }

/**
 * Up to three concrete, rupee-ranked suggestions for a period. Deterministic rules only — every number
 * shown comes from the ledger. Suggestions never recommend specific investment products.
 */
export async function suggestActions(db: Db, cfg: Config, start: string, end: string, s: CycleSummary): Promise<Action[]> {
  const out: Action[] = [];
  const cats = await categoryTotals(db, start, end);
  const wants = cats.filter((c) => c.bucket === "wants");
  const biggest = wants[0];
  if (biggest && biggest.paise >= 2_000_00) {
    const cap = s.caps.find((c) => c.category.toLowerCase() === biggest.category.toLowerCase());
    const target = roundDown(biggest.paise * 0.75, 500_00);
    out.push(cap && biggest.paise > cap.limitPaise
      ? { text: `${biggest.category} went ${formatPaise(biggest.paise - cap.limitPaise)} over its ${formatPaise(cap.limitPaise)} cap (${biggest.count} payments). Keep the cap and check /left before ordering.`, impactPaise: biggest.paise - cap.limitPaise }
      : { text: `${biggest.category} was your biggest want: ${formatPaise(biggest.paise)} over ${biggest.count} payments (avg ${formatPaise(Math.round(biggest.paise / biggest.count))}). A cap of ${formatPaise(target)} saves ~${formatPaise(biggest.paise - target)}: /cap ${biggest.category} ${target / 100}`, impactPaise: biggest.paise - target });
  }
  const small = await db.first<{ n: number; paise: number | null }>(
    `SELECT COUNT(*) AS n, SUM(amount_paise) AS paise FROM transactions WHERE status != 'void' AND direction = 'debit' AND kind = 'expense'
       AND bucket IN ('wants','uncategorised','needs') AND amount_paise < 30000 AND txn_date BETWEEN ? AND ?`, start, end);
  if (small && small.n >= 15 && (small.paise ?? 0) >= 1_500_00) {
    out.push({ text: `${small.n} small payments under ₹300 added up to ${formatPaise(small.paise!)}. Small, frequent buys are the easiest to trim — try a weekly cash-style limit for snacks and quick commerce.`, impactPaise: Math.round(small.paise! * 0.3) });
  }
  const subs = cats.find((c) => c.category === "Subscriptions");
  if (subs && subs.paise >= 500_00) {
    const names = await db.all<{ merchant: string }>(
      `SELECT DISTINCT merchant FROM transactions WHERE category = 'Subscriptions' AND status != 'void' AND txn_date BETWEEN ? AND ? LIMIT 5`, start, end);
    out.push({ text: `Subscriptions cost ${formatPaise(subs.paise)} (${names.map((n) => n.merchant).join(", ")}). Cancel any you didn't use this month.`, impactPaise: Math.round(subs.paise * 0.3) });
  }
  if (s.incomePaise > 0) {
    const saved = s.incomePaise - s.outflowPaise;
    const target = s.incomePaise - s.limitPaise;
    if (target > 0 && saved < target) {
      out.push({ text: `You kept ${formatPaise(Math.max(0, saved))} of ${formatPaise(s.incomePaise)}. On salary day, move ${formatPaise(roundDown(target, 1000_00))} to a separate savings account first, so it isn't there to spend.`, impactPaise: target - Math.max(0, saved) });
    }
  }
  if (s.outflowPaise > s.limitPaise) {
    out.push({ text: `You finished ${formatPaise(s.outflowPaise - s.limitPaise)} over plan. Check /left each morning; your daily allowance resets with the new cycle.`, impactPaise: s.outflowPaise - s.limitPaise });
  }
  const uncat = cats.find((c) => c.bucket === "uncategorised");
  if (uncat && uncat.paise > s.outflowPaise * 0.1) {
    out.push({ text: `${formatPaise(uncat.paise)} (${uncat.count} payments) is uncategorised, so these suggestions can't see it. Label them in /review — it takes a minute.`, impactPaise: Math.round(uncat.paise * 0.05) });
  }
  return out.sort((a, b) => b.impactPaise - a.impactPaise).slice(0, 3);
}

export async function weeklyReviewText(db: Db, cfg: Config, today: string): Promise<string> {
  const start = addDays(today, -6), pStart = addDays(today, -13), pEnd = addDays(today, -7);
  const [spent, prev, cats, prevCats, merchants] = await Promise.all([
    outflowBetween(db, start, today), outflowBetween(db, pStart, pEnd),
    categoryTotals(db, start, today), categoryTotals(db, pStart, pEnd), topMerchants(db, start, today, 3),
  ]);
  const amounts = (await db.all<{ amount_paise: number }>(
    `SELECT amount_paise FROM transactions WHERE status != 'void' AND direction = 'debit' AND kind = 'expense' AND txn_date BETWEEN ? AND ? LIMIT 500`,
    addDays(today, -60), today)).map((r) => r.amount_paise).sort((a, b) => a - b);
  const median = amounts[Math.floor(amounts.length / 2)] ?? 0;
  const unusual = await db.all<{ amount_paise: number; merchant: string | null; txn_date: string }>(
    `SELECT amount_paise, merchant, txn_date FROM transactions WHERE status != 'void' AND direction = 'debit' AND kind = 'expense'
       AND bucket IN ('wants','uncategorised') AND txn_date BETWEEN ? AND ? AND amount_paise >= ? ORDER BY amount_paise DESC LIMIT 2`,
    start, today, Math.max(median * 5, 2_000_00));
  const s = await cycleSummary(db, cfg, today);
  const lines = [`📊 Week ${day(start)} – ${day(today)}`,
    `Spent ${formatPaise(spent)}${prev ? ` (previous week ${formatPaise(prev)}, ${pct(spent, prev) >= 0 ? "+" : ""}${pct(spent, prev)}%)` : ""}`];
  if (cats.length) {
    lines.push("", "Categories:", ...cats.slice(0, 4).map((c) => {
      const p = prevCats.find((x) => x.category === c.category)?.paise ?? 0;
      const delta = c.paise - p;
      return `• ${c.category}: ${formatPaise(c.paise)}${p ? ` (${delta >= 0 ? "↑" : "↓"} ${formatPaise(Math.abs(delta))})` : ""}`;
    }));
  }
  if (merchants.length) lines.push("", "Top merchants:", ...merchants.map((m) => `• ${m.merchant}: ${formatPaise(m.paise)} (${m.count})`));
  if (unusual.length) lines.push("", "Stood out:", ...unusual.map((u) => `• ${formatPaise(u.amount_paise)} at ${u.merchant ?? "?"} on ${day(u.txn_date)}`));
  lines.push("", `Cycle so far: ${formatPaise(s.outflowPaise)} of ${formatPaise(s.limitPaise)} · safe to spend ${formatPaise(s.safeToSpendPaise)} (~${formatPaise(s.dailyAllowancePaise)}/day)`);
  const [a] = await suggestActions(db, cfg, s.cycle.start, today, s);
  if (a) lines.push("", `→ ${a.text}`);
  return lines.join("\n");
}

export async function cycleReviewText(db: Db, cfg: Config, cycleStartDate: string, today: string): Promise<string> {
  const s = await cycleSummary(db, cfg, today, cycleStartDate);
  const { start, end } = s.cycle;
  const fixed = s.byCategory.filter((c) => c.bucket === "fixed").reduce((a, c) => a + c.paise, 0);
  const everyday = s.outflowPaise - fixed;
  const card = await db.first<{ p: number | null }>(
    `SELECT SUM(t.amount_paise) AS p FROM transactions t JOIN accounts a ON a.id = t.account_id
      WHERE a.kind = 'credit_card' AND t.direction = 'debit' AND t.kind = 'expense' AND t.status != 'void' AND t.txn_date BETWEEN ? AND ?`, start, end);
  const merchants = await topMerchants(db, start, end, 5);
  const unparsed = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM raw_events WHERE status = 'unparsed' AND received_at >= ?", start);
  const lines = [`🧾 Salary cycle ${s.cycle.label}`];
  if (s.incomePaise) {
    const saved = s.incomePaise - s.outflowPaise;
    lines.push(`Income ${formatPaise(s.incomePaise)} · spent ${formatPaise(s.outflowPaise)} · kept ${formatPaise(saved)} (${Math.round((saved / s.incomePaise) * 100)}%)`);
  } else {
    lines.push(`Spent ${formatPaise(s.outflowPaise)} (no salary credit recorded in this cycle)`);
  }
  lines.push(`Plan ${formatPaise(s.limitPaise)}: ${s.outflowPaise > s.limitPaise ? `over by ${formatPaise(s.outflowPaise - s.limitPaise)} 🔴` : `under by ${formatPaise(s.limitPaise - s.outflowPaise)} ✅`}`,
    `Fixed ${formatPaise(fixed)} · everyday ${formatPaise(everyday)}${s.investedPaise ? ` · invested ${formatPaise(s.investedPaise)}` : ""}`,
    `On credit cards: ${formatPaise(card?.p ?? 0)}${s.cardSettledPaise ? ` · card bills paid ${formatPaise(s.cardSettledPaise)}` : ""}`);
  if (merchants.length) lines.push("", "Top merchants:", ...merchants.map((m) => `• ${m.merchant}: ${formatPaise(m.paise)} (${m.count})`));
  if (s.bills.length) lines.push("", "Bills:", ...s.bills.map((b) => `• ${b.name}: ${b.paidTxnId ? `paid ${formatPaise(b.paidPaise!)}` : `NOT seen (expected ${formatPaise(b.amount_paise)})`}`));
  const gaps = [s.openReview ? `${s.openReview} item(s) in /review` : "", unparsed?.n ? `${unparsed.n} unreadable message(s)` : ""].filter(Boolean);
  if (gaps.length) lines.push("", `⚠️ Numbers may be incomplete: ${gaps.join(", ")}.`);
  const actions = await suggestActions(db, cfg, start, end, s);
  if (actions.length) lines.push("", "Three things for next cycle:", ...actions.map((a, i) => `${i + 1}. ${a.text}`));
  const goals = await goalProgress(db, today);
  if (goals.length) lines.push("", "Goals:", ...goals.map((g) => `• ${g.name}: ${formatPaise(g.progressPaise)} of ${formatPaise(g.target_paise)} (${g.pct}%)${g.monthlyNeededPaise !== null ? ` · ~${formatPaise(g.monthlyNeededPaise)}/month needed` : ""}`));
  lines.push("", "See /plan for a suggested split of your next salary.");
  return lines.join("\n");
}

export async function planText(db: Db, cfg: Config, today: string): Promise<string> {
  const cur = await resolveCycle(db, cfg, today);
  const last = await resolveCycle(db, cfg, addDays(cur.start, -1));
  const salary = await db.first<{ amount_paise: number }>(
    "SELECT amount_paise FROM transactions WHERE kind = 'income' AND category = 'Salary' AND status != 'void' ORDER BY txn_date DESC LIMIT 1");
  const income = salary?.amount_paise ?? cfg.expectedSalaryPaise;
  const obs = await activeObligations(db);
  const bills = obs.filter((o) => o.counts_in_limit).reduce((a, o) => a + o.amount_paise, 0);
  const sips = obs.filter((o) => !o.counts_in_limit).reduce((a, o) => a + o.amount_paise, 0);
  const cats = await categoryTotals(db, last.start, last.end);
  const everydayLast = cats.filter((c) => c.bucket !== "fixed").reduce((a, c) => a + c.paise, 0);
  const needsLast = cats.filter((c) => c.bucket === "needs").reduce((a, c) => a + c.paise, 0);
  const room = Math.max(0, cfg.cycleLimitPaise - bills);
  const everydayTarget = roundDown(everydayLast > 0 ? Math.min(everydayLast, room) : room, 1000_00);
  const payYourself = roundDown(income - bills - everydayTarget - cfg.bufferPaise - sips, 1000_00);
  const emergency = 6 * (bills + needsLast);
  const goals = await goalProgress(db, today);
  const goalNeed = goals.reduce((a, g) => a + (g.monthlyNeededPaise ?? 0), 0);
  const pyf = Math.max(0, payYourself);
  const goalLines = goals.length ? ["", "Goals:", ...goals.map((g) => `• ${g.name}: ${formatPaise(g.progressPaise)} of ${formatPaise(g.target_paise)} (${g.pct}%)${g.monthlyNeededPaise !== null ? ` · ~${formatPaise(g.monthlyNeededPaise)}/month to reach it by ${g.target_date}` : ""}`),
    goalNeed ? (pyf >= goalNeed ? `Pay-yourself-first covers your goals (${formatPaise(goalNeed)}/month) with ${formatPaise(pyf - goalNeed)} to spare.`
      : `⚠️ Goals need ${formatPaise(goalNeed)}/month but pay-yourself-first is ${formatPaise(pyf)} — ${formatPaise(goalNeed - pyf)} short. Lower the everyday target or move a goal date.`) : ""] : [];
  return [
    `🗓 Suggested split of ${formatPaise(income)}${salary ? "" : " (expected salary — none recorded yet)"}`,
    `• Bills you track: ${formatPaise(bills)}${obs.length ? "" : " (none yet — add with /bill Rent 40000 1)"}`,
    `• Everyday spending target: ${formatPaise(everydayTarget)}${everydayLast ? ` (last cycle you spent ${formatPaise(everydayLast)})` : ""}`,
    cfg.bufferPaise ? `• Buffer: ${formatPaise(cfg.bufferPaise)}` : "",
    sips ? `• SIPs already set: ${formatPaise(sips)}` : "",
    `• Pay yourself first: ${formatPaise(Math.max(0, payYourself))} — move it on salary day.`,
    ...goalLines,
    "",
    `Order of priorities (general guidance, not investment advice):`,
    `1. Clear revolving credit-card balances and high-interest loans first.`,
    `2. Build an emergency fund of ~6 months of bills + needs${emergency ? ` (≈ ${formatPaise(emergency)} from last cycle)` : ""}.`,
    `3. Then invest the rest per your goals and risk — consider a SEBI-registered adviser for product choices.`,
  ].filter((l) => l !== "").join("\n");
}

export interface AffordAnswer { text: string; suggestPause: boolean }

export async function affordText(db: Db, cfg: Config, today: string, amountPaise: number, categoryHint: string | null): Promise<AffordAnswer> {
  const s = await cycleSummary(db, cfg, today);
  const after = s.safeToSpendPaise - amountPaise;
  const dailyNow = s.dailyAllowancePaise, dailyAfter = Math.max(0, Math.floor(after / s.daysLeft));
  const lines = [`🤔 ${formatPaise(amountPaise)}?`];
  if (after < 0) lines.push(`❌ Doesn't fit: you'd be ${formatPaise(-after)} short of covering your plan${s.unpaidBillsPaise ? " and the bills still due" : ""}.`);
  else if (dailyAfter < dailyNow * 0.5) lines.push(`⚠️ Fits, but tight: your daily allowance drops ${formatPaise(dailyNow)} → ${formatPaise(dailyAfter)} for ${s.daysLeft} day(s).`);
  else lines.push(`✅ Fits: safe to spend goes ${formatPaise(s.safeToSpendPaise)} → ${formatPaise(after)} (~${formatPaise(dailyAfter)}/day).`);
  if (categoryHint) {
    const cap = s.caps.find((c) => c.category.toLowerCase() === categoryHint.toLowerCase());
    if (cap) {
      const capAfter = cap.spentPaise + amountPaise;
      lines.push(`${cap.category}: ${formatPaise(capAfter)} / ${formatPaise(cap.limitPaise)} after this${capAfter > cap.limitPaise ? " — over the cap" : ""}.`);
    }
  }
  const suggestPause = amountPaise >= cfg.pauseThresholdPaise;
  if (suggestPause) lines.push("", "Big buys feel less urgent after a night's sleep. Want a reminder tomorrow to decide?");
  return { text: lines.join("\n"), suggestPause };
}
