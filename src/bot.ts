import type { AppDeps } from "./app";
import { cycleSummary, type CycleSummary } from "./budget";
import { CATEGORY_MENU } from "./categorise";
import { loadConfig, saveSetting, type Config } from "./config";
import { sourceStatuses } from "./health";
import { cancelJob, commitJob, createImport, setImportAccount, type CreateResult, type ImportSummary } from "./importer";
import type { Deps } from "./ingest";
import { formatPaise, ordinal } from "./money";
import { categoryKeyboard } from "./notify";
import { confirmSelfTransfer, keepReview, mergeReview, replayUnparsed, ruleFromTxn, setCategory, voidReview } from "./review";
import { downloadTelegramFile, markupOf, sendTelegram, tgCall, type Keyboard } from "./telegram";
import { addObligation, inferBillKind, setObligationStatus } from "./obligations";
import { canonicalCategory, removeCap, setCap } from "./caps";
import { affordText, cycleReviewText, parseAmountInput, planText, weeklyReviewText } from "./reviews";
import { addDays, istDate } from "./time";
import { sendLoginLink } from "./web";
import { answerQuestion, parseQuestion } from "./ask";
import { addGoal, goalProgress, parseTargetDate, type GoalProgress } from "./goals";
import { storeDocument } from "./documents";
import type { Direction, Kind } from "./types";

const MAX_STATEMENT_BYTES = 2 * 1024 * 1024;

export interface TgUpdate {
  message?: { chat?: { id?: number }; text?: string; caption?: string; document?: { file_id: string; file_name?: string; file_size?: number } };
  callback_query?: { id: string; data?: string; from?: { id?: number }; message?: { message_id: number; chat?: { id?: number }; text?: string } };
}

const deps = async (d: AppDeps): Promise<Deps> => ({ db: d.db, cfg: await loadConfig(d.db), now: d.now, newId: d.newId });

export async function handleTelegram(d: AppDeps, update: TgUpdate): Promise<void> {
  const token = d.env.TELEGRAM_BOT_TOKEN, owner = d.env.TELEGRAM_CHAT_ID;
  if (!token) return;
  const say = (chatId: string, text: string, kb?: Keyboard) => sendTelegram(d.fetchFn, token, chatId, text, false, kb);

  if (update.callback_query) {
    const q = update.callback_query;
    const chatId = String(q.message?.chat?.id ?? "");
    if (!owner || chatId !== owner || String(q.from?.id ?? "") !== owner) {
      await tgCall(d.fetchFn, token, "answerCallbackQuery", { callback_query_id: q.id });
      return;
    }
    const res = await onButton(d, q.data ?? "");
    await tgCall(d.fetchFn, token, "answerCallbackQuery", { callback_query_id: q.id, text: res.toast?.slice(0, 190) });
    if (q.message && (res.text !== undefined || res.keyboard !== undefined)) {
      await tgCall(d.fetchFn, token, "editMessageText", {
        chat_id: chatId, message_id: q.message.message_id, text: res.text ?? q.message.text ?? "…", reply_markup: markupOf(res.keyboard ?? []),
      });
    }
    return;
  }

  const m = update.message;
  const chatId = String(m?.chat?.id ?? "");
  if (!m || !chatId) return;
  if (!owner) {
    // Setup mode: only tell the owner their chat id so it can be configured.
    if (m.text?.startsWith("/whoami")) await say(chatId, `Your chat id: ${chatId}`);
    return;
  }
  if (chatId !== owner) return; // strangers are ignored silently

  if (m.document) {
    const f = await downloadTelegramFile(d.fetchFn, token, m.document.file_id, MAX_STATEMENT_BYTES);
    if (!f.ok) { await say(chatId, `📄 ${f.error}`); return; }
    if (f.bytes[0] === 0x25 && f.bytes[1] === 0x50 && f.bytes[2] === 0x44 && f.bytes[3] === 0x46) {
      // PDFs (often password-protected) are opened in the dashboard so the password never passes through Telegram or the server.
      const r = await storeDocument(d.db, d.newId, { source: "telegram", fileName: m.document.file_name ?? null, bytes: f.bytes, receivedAt: d.now().toISOString() });
      await say(chatId, r.status === "rejected" ? `📄 Can't keep that PDF: ${r.reason}.`
        : `📄 Got it${r.status === "duplicate" ? " (already waiting)" : ""}. Open the dashboard → More → Import to read it — if it's password-protected, type the password there; it never leaves your phone.\n/dashboard`);
      return;
    }
    const r = await createImport(await deps(d), { bytes: f.bytes, fileName: m.document.file_name ?? null, channel: "telegram" });
    const out = importMessage(r);
    await say(chatId, out.text, out.keyboard);
    return;
  }

  const text = m.text?.trim() ?? "";
  if (!text) return;
  if (!text.startsWith("/")) {
    const q = parseQuestion(text.slice(0, 300));
    if (q.kind === "afford") {
      // Same answer and 24-hour pause offer as /afford.
      const a = await affordText(d.db, await loadConfig(d.db), istDate(d.now()), q.amountPaise, q.subject);
      await say(chatId, a.text, a.suggestPause ? [[{ text: "⏰ Remind me in 24h", data: `rem:${q.amountPaise}` }, { text: "No thanks", data: "n" }]] : undefined);
      return;
    }
    await say(chatId, await answerQuestion(d.db, await loadConfig(d.db), istDate(d.now()), text.slice(0, 300)));
    return;
  }
  const cmd = text.split(/\s+/)[0]!.split("@")[0]!.toLowerCase();
  const cfg = await loadConfig(d.db);
  switch (cmd) {
    case "/today": await say(chatId, await todayText(d, cfg)); return;
    case "/month": case "/left": await say(chatId, fmtSummary(await cycleSummary(d.db, cfg, istDate(d.now())))); return;
    case "/status": await say(chatId, await statusText(d, cfg)); return;
    case "/review": await sendReviews(d, chatId); return;
    case "/replay": {
      const r = await replayUnparsed(await deps(d));
      await say(chatId, `Re-parsed ${r.examined} stored message(s): ${r.recovered} recovered, ${r.ignored} now ignored, ${r.still} still unreadable.`);
      return;
    }
    case "/dashboard": {
      const r = d.origin ? await sendLoginLink(d, d.origin) : "failed";
      if (r !== "sent") await say(chatId, r === "rate_limited" ? "Too many sign-in links in 10 minutes — wait a bit." : "Couldn't create a sign-in link.");
      return;
    }
    case "/goals": {
      const gs = await goalProgress(d.db, istDate(d.now()));
      await say(chatId, gs.length ? ["Goals:", ...gs.map(goalLine)].join("\n")
        : "No goals yet. Example: /goal Emergency fund 600000 2027-06  (name, target ₹, optional month)");
      return;
    }
    case "/goal": {
      const g = /^\/goal\S*\s+(.+?)\s+(\S+?)(?:\s+(\d{4}-\d{1,2}(?:-\d{1,2})?|[a-z]{3,9}[\s-]\d{4}))?\s*$/i.exec(text);
      const paise = g ? parseAmountInput(g[2]!) : null;
      const target = g?.[3] ? parseTargetDate(g[3], istDate(d.now())) : null;
      if (!g || !paise || (g[3] && !target)) { await say(chatId, "Usage: /goal <name> <target ₹> [YYYY-MM]\ne.g. /goal Emergency fund 600000 2027-06"); return; }
      await addGoal(d.db, { id: d.newId(), name: g[1]!.trim().slice(0, 60), targetPaise: paise, targetDate: target }, d.now().toISOString());
      const [p] = (await goalProgress(d.db, istDate(d.now()))).filter((x) => x.name === g[1]!.trim().slice(0, 60));
      await say(chatId, `✅ Goal added.\n${p ? goalLine(p) : ""}\nSet what's already saved, or the payee whose investments count toward it, on the dashboard (Plan → Goals).`);
      return;
    }
    case "/import":
      await say(chatId, "Send the statement file here (CSV, or the .xls download from net banking). I'll show a preview before anything is saved.");
      return;
    case "/week": await say(chatId, await weeklyReviewText(d.db, cfg, istDate(d.now()))); return;
    case "/cycle": {
      const s = await cycleSummary(d.db, cfg, istDate(d.now()));
      await say(chatId, await cycleReviewText(d.db, cfg, addDays(s.cycle.start, -1), istDate(d.now())));
      return;
    }
    case "/plan": await say(chatId, await planText(d.db, cfg, istDate(d.now()))); return;
    case "/afford": {
      const [, amt, ...rest] = text.split(/\s+/);
      const paise = parseAmountInput(amt ?? "");
      if (!paise) { await say(chatId, "Usage: /afford 5000 [category], e.g. /afford 3k Shopping"); return; }
      const a = await affordText(d.db, cfg, istDate(d.now()), paise, rest.length ? rest.join(" ") : null);
      await say(chatId, a.text, a.suggestPause ? [[{ text: "⏰ Remind me in 24h", data: `rem:${paise}` }, { text: "No thanks", data: "n" }]] : undefined);
      return;
    }
    case "/limit": case "/buffer": {
      const paise = parseAmountInput(text.split(/\s+/).slice(1).join(" "));
      if (paise === null) { await say(chatId, cmd === "/limit" ? `Your cycle limit is ${formatPaise(cfg.cycleLimitPaise)}. Change it: /limit 150000` : `Buffer is ${formatPaise(cfg.bufferPaise)}. Change it: /buffer 5000`); return; }
      await saveSetting(d.db, cmd === "/limit" ? "cycleLimitPaise" : "bufferPaise", paise);
      await say(chatId, `✅ ${cmd === "/limit" ? "Cycle limit" : "Buffer"} set to ${formatPaise(paise)}.\n\n${fmtSummary(await cycleSummary(d.db, await loadConfig(d.db), istDate(d.now())))}`);
      return;
    }
    case "/cap": {
      const parts = text.split(/\s+/).slice(1);
      const last = parts.pop() ?? "";
      const category = parts.join(" ").trim();
      if (!category) { await say(chatId, "Usage: /cap Food delivery 5000   (or /cap Food delivery off)"); return; }
      if (/^off$/i.test(last)) {
        const { name } = await canonicalCategory(d.db, category);
        await removeCap(d.db, name);
        await say(chatId, `Cap removed for ${name}.`);
        return;
      }
      const paise = parseAmountInput(last);
      if (!paise) { await say(chatId, "Usage: /cap Food delivery 5000"); return; }
      const { name, known } = await setCap(d.db, category, paise, d.now().toISOString());
      await say(chatId, `✅ ${name} capped at ${formatPaise(paise)} per cycle. Every payment over it will be a loud alert.${known ? "" : "\n(No payments in that category yet — check the spelling matches your categories.)"}`);
      return;
    }
    case "/caps": {
      const s = await cycleSummary(d.db, cfg, istDate(d.now()));
      await say(chatId, s.caps.length
        ? ["Category caps this cycle:", ...s.caps.map((c) => `${c.spentPaise > c.limitPaise ? "🔴" : c.spentPaise >= c.limitPaise * cfg.categoryWarnAt ? "🟠" : "🟢"} ${c.category}: ${formatPaise(c.spentPaise)} / ${formatPaise(c.limitPaise)}`)].join("\n")
        : "No caps yet. Example: /cap Food delivery 5000");
      return;
    }
    case "/bills": {
      const s = await cycleSummary(d.db, cfg, istDate(d.now()));
      if (!s.bills.length) { await say(chatId, "No bills tracked yet. Add one: /bill Rent 40000 1  (name, amount, day of month). I'll also suggest recurring payments I notice."); return; }
      await say(chatId, [`Bills this cycle (${s.cycle.label}):`, ...s.bills.map((b) => `${b.paidTxnId ? "✅" : "⏳"} ${b.name}: ${formatPaise(b.amount_paise)}${b.due_day ? ` · ~${ordinal(b.due_day)}` : ""}${b.paidTxnId ? ` · paid ${formatPaise(b.paidPaise!)} on ${b.paidDate}` : ""}${b.counts_in_limit ? "" : " (savings)"}`),
        "", `Still due: ${formatPaise(s.unpaidBillsPaise)}`].join("\n"),
        s.bills.map((b) => [{ text: `Stop tracking ${b.name.slice(0, 20)}`, data: `obx:${b.id}` }]));
      return;
    }
    case "/bill": {
      const m = /^\/bill\S*\s+(.+?)\s+(\S+)(?:\s+(\d{1,2}))?\s*$/i.exec(text);
      const paise = m ? parseAmountInput(m[2]!) : null;
      if (!m || !paise) { await say(chatId, "Usage: /bill <payee as it appears> <amount> [day]\ne.g. /bill Rent 40000 1 · /bill Netflix 649 5 · /bill Fibe 12000 5"); return; }
      const name = m[1]!.trim();
      const kind = inferBillKind(name);
      await addObligation(d.db, { id: d.newId(), name, pattern: name, amount_paise: paise, due_day: m[3] ? Number(m[3]) : null, kind,
        counts_in_limit: kind === "sip" ? 0 : 1, created_from: "user" }, d.now().toISOString());
      await say(chatId, `✅ Tracking ${name}: ${formatPaise(paise)}${m[3] ? ` around the ${ordinal(Number(m[3]))}` : ""}. It's set aside from Safe to Spend until a matching payment appears.${kind === "sip" ? " (Counted as savings, not spending.)" : ""}`);
      return;
    }
    default:
      await say(chatId, [
        "Daily: /today /left /afford 2000",
        "Reviews: /week /cycle /plan /goals",
        "Plan: /limit 150000 /buffer 5000 /cap Food delivery 5000 /caps /bills /bill Rent 40000 1",
        "Data: /review /import /status /replay",
        "Dashboard: /dashboard (sends a sign-in link)",
        "Or just ask: “how much did I spend on Swiggy this month?”",
      ].join("\n"));
  }
}

interface ButtonResult { toast?: string; text?: string; keyboard?: Keyboard }

async function onButton(d: AppDeps, data: string): Promise<ButtonResult> {
  const dp = await deps(d);
  const [op, a, b] = data.split(":");
  switch (op) {
    case "e": return { keyboard: categoryKeyboard(a!) };
    case "c": {
      const r = await setCategory(dp, a!, Number(b));
      if (!r.ok) return { toast: "That transaction can't be changed." };
      const kb: Keyboard | undefined = r.canMakeRule
        ? [[{ text: `Always for ${r.merchant!.slice(0, 24)}`, data: `r:${a}:${b}` }, { text: "Just this once", data: "n" }]]
        : [];
      return { toast: `Saved: ${r.label}`, text: `✅ Categorised as ${r.label}${r.canMakeRule ? "" : "."}`, keyboard: kb };
    }
    case "r": {
      const r = await ruleFromTxn(dp, a!, Number(b));
      return r.ok
        ? { toast: "Rule saved", text: `✅ Rule saved: ${CATEGORY_MENU[Number(b)]?.label} from now on${r.applied ? ` (also applied to ${r.applied} earlier payment(s))` : ""}.`, keyboard: [] }
        : { toast: "Couldn't create that rule." };
    }
    case "n": return { keyboard: [] };
    case "m": return (await mergeReview(dp, a!)) ? { toast: "Merged", text: "✅ Merged — counted once.", keyboard: [] } : { toast: "Already handled." };
    case "k": return (await keepReview(dp, a!)) ? { toast: "Kept", text: "✅ Kept as is.", keyboard: [] } : { toast: "Already handled." };
    case "v": return (await voidReview(dp, a!)) ? { toast: "Removed", text: "🗑 Removed from totals (kept in the audit log).", keyboard: [] } : { toast: "Already handled." };
    case "t": return (await confirmSelfTransfer(dp, a!)) ? { toast: "Marked as transfer", text: "✅ Marked as your own transfer — not spending.", keyboard: [] } : { toast: "Already handled." };
    case "ia": { const o = importMessage(await setImportAccount(dp, a!, b!)); return { text: o.text, keyboard: o.keyboard ?? [] }; }
    case "ic": {
      const r = await commitJob(dp, a!, queryBudget(d));
      if (!r.ok) return { toast: r.error, text: `⚠️ ${r.error}`, keyboard: [] };
      if (!r.done) {
        return { toast: "Importing…", keyboard: [], text:
          `⏳ Importing${r.remaining === null ? "…" : `: ${r.processed} done, ${r.remaining} to go.`} I'll finish in the background (a few rows a minute on the free plan) and message you when it's complete.` };
      }
      return { toast: "Imported", keyboard: [], text: importDoneText(r.summary) };
    }
    case "ix": return (await cancelJob(dp, a!)) ? { toast: "Cancelled", text: "Import cancelled. Nothing was saved.", keyboard: [] } : { toast: "Already closed." };
    case "oby": return (await setObligationStatus(d.db, a!, "active")) ? { toast: "Tracking", text: "✅ Tracking this as a monthly bill — it's set aside from Safe to Spend until paid. See /bills.", keyboard: [] } : { toast: "Already handled." };
    case "obn": return (await setObligationStatus(d.db, a!, "dismissed")) ? { toast: "Ignored", text: "OK — I won't suggest it again.", keyboard: [] } : { toast: "Already handled." };
    case "obx": return (await setObligationStatus(d.db, a!, "dismissed")) ? { toast: "Stopped", text: "Stopped tracking that bill.", keyboard: [] } : { toast: "Already handled." };
    case "rem": {
      const paise = Number(a);
      if (!Number.isSafeInteger(paise) || paise <= 0) return { toast: "Invalid" };
      await d.db.run("INSERT INTO reminders (id, due_at, text, created_at) VALUES (?,?,?,?)", d.newId(),
        new Date(d.now().getTime() + 24 * 3600_000).toISOString(),
        `⏰ Yesterday you were weighing a ${formatPaise(paise)} purchase. Still want it? Check first: /afford ${paise / 100}`, d.now().toISOString());
      return { toast: "Reminder set", text: "⏰ OK — I'll ask you again in 24 hours.", keyboard: [] };
    }
    default: return { toast: "Unknown action" };
  }
}

export function goalLine(g: GoalProgress): string {
  return `• ${g.name}: ${formatPaise(g.progressPaise)} of ${formatPaise(g.target_paise)} (${g.pct}%)${g.monthlyNeededPaise !== null ? ` · needs ~${formatPaise(g.monthlyNeededPaise)}/month until ${g.target_date}` : ""}`;
}

export function queryBudget(d: AppDeps): number {
  const n = Number(d.env.D1_QUERY_BUDGET ?? "45");
  return Number.isFinite(n) && n >= 20 ? n : 45;
}

export function importDoneText(s: ImportSummary): string {
  const c = s.committed!;
  return [
    `✅ Imported ${s.fileName ?? "statement"}`,
    `${c.linked} confirmed existing · ${c.created} added · ${c.review} to review`,
    s.newRows ? `${formatPaise(s.newDebitPaise)} of spending had never been alerted — now counted.` : "Nothing was missing from live alerts. 👍",
    s.notInStatement ? `${s.notInStatement} alert(s) aren't in this statement — see /review.` : "",
  ].filter(Boolean).join("\n");
}

export function importMessage(r: CreateResult): { text: string; keyboard?: Keyboard } {
  if (r.status === "error") return { text: `📄 ${r.error}` };
  if (r.status === "needs_account") {
    if (!r.choices.length) return { text: "📄 I couldn't tell which account this statement is for, and no accounts exist yet. Let one alert/SMS arrive first, or import via the API with ?account=." };
    return { text: "📄 Which account is this statement for?", keyboard: r.choices.map((id) => [{ text: id, data: `ia:${r.jobId}:${id}` }]) };
  }
  const s: ImportSummary = r.summary;
  const lines = [
    `📄 Preview — ${s.fileName ?? "statement"}`,
    `Account ${s.accountId}${s.period ? ` · ${s.period.start} → ${s.period.end}` : ""}`,
    `${s.totalRows} transactions in file`,
    `• ${s.matched} match payments already recorded (will be confirmed)`,
    `• ${s.newRows} not seen before${s.newDebitPaise ? ` (${formatPaise(s.newDebitPaise)} of spending missed by alerts)` : ""}`,
  ];
  if (s.review) lines.push(`• ${s.review} uncertain match(es) → review queue`);
  if (s.alreadyImported) lines.push(`• ${s.alreadyImported} already imported earlier (skipped)`);
  if (s.notInStatement) lines.push(`• ${s.notInStatement} recorded alert(s) aren't in this statement → review`);
  if (s.errors.length) lines.push(`• ${s.errors.length} unreadable row(s) skipped: ${s.errors.slice(0, 3).map((e) => `row ${e.rowNo} (${e.reason})`).join(", ")}`);
  const nothing = s.matched + s.newRows + s.review === 0;
  if (nothing) lines.push("", "Nothing new to import.");
  return { text: lines.join("\n"), keyboard: nothing
    ? [[{ text: "Close", data: `ix:${r.jobId}` }]]
    : [[{ text: "✅ Import", data: `ic:${r.jobId}` }, { text: "✖ Cancel", data: `ix:${r.jobId}` }]] };
}

async function sendReviews(d: AppDeps, chatId: string): Promise<void> {
  const token = d.env.TELEGRAM_BOT_TOKEN!;
  const rows = await d.db.all<{ id: string; reason: string; transaction_id: string; amount_paise: number; merchant: string | null; txn_date: string; account_id: string; cand_date: string | null; cand_merchant: string | null }>(
    `SELECT r.id, r.reason, r.transaction_id, t.amount_paise, t.merchant, t.txn_date, t.account_id, c.txn_date AS cand_date, c.merchant AS cand_merchant
       FROM review_items r JOIN transactions t ON t.id = r.transaction_id LEFT JOIN transactions c ON c.id = r.candidate_txn_id
      WHERE r.status = 'open' AND t.status != 'void' ORDER BY t.txn_date DESC LIMIT 6`);
  const total = (await d.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM review_items r JOIN transactions t ON t.id = r.transaction_id WHERE r.status='open' AND t.status != 'void'`))?.n ?? 0;
  if (!rows.length) { await sendTelegram(d.fetchFn, token, chatId, "Nothing to review. 🎉", false); return; }
  await sendTelegram(d.fetchFn, token, chatId, `${total} item(s) to review${total > rows.length ? ` — showing the latest ${rows.length}` : ""}:`, true);
  for (const r of rows) {
    const what = `${r.txn_date} · ${formatPaise(r.amount_paise)} · ${r.merchant ?? "unknown"} (${r.account_id})`;
    let text = what, kb: Keyboard = [];
    switch (r.reason) {
      case "uncategorised": text = `❓ What was this?\n${what}`; kb = categoryKeyboard(r.transaction_id); break;
      case "possible_duplicate":
        text = `👯 Possible duplicate\n${what}\nlooks like ${r.cand_date} · ${r.cand_merchant ?? "unknown"}`;
        kb = [[{ text: "Same payment — merge", data: `m:${r.id}` }, { text: "Different — keep both", data: `k:${r.id}` }]]; break;
      case "not_in_statement":
        text = `🧾 Alert not found in the bank statement\n${what}`;
        kb = [[{ text: "It happened — keep", data: `k:${r.id}` }, { text: "Didn't happen — remove", data: `v:${r.id}` }]]; break;
      case "possible_self_transfer":
        text = `↔️ Money out and in between your accounts?\n${what}\nmatches a credit on ${r.cand_date}`;
        kb = [[{ text: "Yes, my own transfer", data: `t:${r.id}` }, { text: "No — real spending", data: `k:${r.id}` }]]; break;
      default: kb = [[{ text: "OK", data: `k:${r.id}` }]];
    }
    await sendTelegram(d.fetchFn, token, chatId, text, true, kb);
  }
}

export function fmtSummary(s: CycleSummary): string {
  const lines = [
    `Salary cycle ${s.cycle.label}`,
    `Spent: ${formatPaise(s.outflowPaise)} / ${formatPaise(s.limitPaise)}`,
    s.remainingPaise >= 0 ? `Left in plan: ${formatPaise(s.remainingPaise)}` : `Over plan by ${formatPaise(-s.remainingPaise)}`,
  ];
  if (s.unpaidBillsPaise || s.bufferPaise) {
    lines.push(`Bills still due: ${formatPaise(s.unpaidBillsPaise)}${s.bufferPaise ? ` · buffer ${formatPaise(s.bufferPaise)}` : ""}`);
  }
  lines.push(s.safeToSpendPaise >= 0
    ? `Safe to spend: ${formatPaise(s.safeToSpendPaise)} · ~${formatPaise(s.dailyAllowancePaise)}/day for ${s.daysLeft} day(s)`
    : `Safe to spend: used up (${formatPaise(-s.safeToSpendPaise)} short)`);
  if (s.projectedPaise !== null) lines.push(`Pace estimate for the cycle: ${formatPaise(s.projectedPaise)}`);
  if (s.incomePaise) lines.push(`Income: ${formatPaise(s.incomePaise)}`);
  if (s.investedPaise) lines.push(`Invested: ${formatPaise(s.investedPaise)}`);
  const top = s.byCategory.filter((c) => c.paise > 0).slice(0, 6);
  if (top.length) lines.push("", "Top categories:", ...top.map((c) => {
    const cap = s.caps.find((x) => x.category.toLowerCase() === c.category.toLowerCase());
    return `• ${c.category}: ${formatPaise(c.paise)} (${c.count})${cap ? ` of ${formatPaise(cap.limitPaise)} cap${c.paise > cap.limitPaise ? " 🔴" : ""}` : ""}`;
  }));
  if (s.openReview) lines.push("", `${s.openReview} item(s) need review — /review`);
  return lines.join("\n");
}

export async function todayText(d: AppDeps, cfg: Config): Promise<string> {
  const today = istDate(d.now());
  const rows = await d.db.all<{ amount_paise: number; merchant: string | null; category: string; kind: Kind; direction: Direction }>(
    "SELECT amount_paise, merchant, category, kind, direction FROM transactions WHERE txn_date = ? AND status != 'void' ORDER BY first_seen_at", today);
  const spend = rows.filter((r) => (r.kind === "expense" || r.kind === "debt_payment") && r.direction === "debit");
  const total = spend.reduce((a, r) => a + r.amount_paise, 0);
  const s = await cycleSummary(d.db, cfg, today);
  const items = spend.slice(-10).map((r) => `• ${formatPaise(r.amount_paise)} ${r.merchant ?? "?"} (${r.category})`);
  return [`Today: ${formatPaise(total)} across ${spend.length} payment(s)`, ...items, "", fmtSummary(s)].join("\n");
}

async function statusText(d: AppDeps, cfg: Config): Promise<string> {
  const st = await sourceStatuses(d.db, cfg, d.now());
  const icon = { ok: "✅", stale: "⚠️", never: "⚪", error: "❌" } as const;
  const ago = (iso: string | null) => (iso ? `${Math.round((d.now().getTime() - Date.parse(iso)) / 60000)} min ago` : "never");
  const lines = st.map((s) => `${icon[s.state]} ${s.source}: last contact ${ago(s.lastSeenAt)}, last event ${ago(s.lastEventAt)}${s.lastError ? `\n   error: ${s.lastError.slice(0, 120)}` : ""}`);
  const unparsed = await d.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM raw_events WHERE status='unparsed'");
  if (unparsed?.n) lines.push(`❓ ${unparsed.n} message(s) could not be parsed — fix the parser, then /replay.`);
  const lastImport = await d.db.all<{ account_id: string; at: string }>(
    "SELECT account_id, MAX(committed_at) AS at FROM import_jobs WHERE status='committed' GROUP BY account_id");
  if (lastImport.length) lines.push("", "Last statement import:", ...lastImport.map((r) => `• ${r.account_id}: ${r.at.slice(0, 10)}`));
  lines.push("", "SMS has no heartbeat: silence can mean no payments or a broken Shortcut.");
  return lines.join("\n");
}
