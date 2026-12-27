// Paisa Watch dashboard. Plain ES modules, no framework. The only third-party code is pdf.js
// (Mozilla, Apache-2.0), loaded on demand to read statement PDFs on this device.
import { extractPages, gpayAccountId, gpayFromPages, GPAY_TSV_HEADER, pdfToRows, rowsToTsv } from "./pdfrows.js";
// Every dynamic value is inserted through esc() — never trust merchant names or bank text.

const $ = (sel, root = document) => root.querySelector(sel);
const view = $("#view");
const sheet = $("#sheet");
let meta = null;

// ---------- helpers ----------
const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
const inr = new Intl.NumberFormat("en-IN");
/** Paise → "₹1,51,235" or "₹269.90". */
export function rupees(paise, { sign = false } = {}) {
  const n = Number(paise) || 0, abs = Math.abs(n), r = Math.floor(abs / 100), p = abs % 100;
  return `${n < 0 ? "−" : sign && n > 0 ? "+" : ""}₹${inr.format(r)}${p ? "." + String(p).padStart(2, "0") : ""}`;
}
/** "1,500.50" / "1500" / "1.5k" → paise; null if invalid. */
export function toPaise(s) {
  const m = /^\s*₹?\s*([\d,]*\.?\d+)\s*(k|l|lakh)?\s*$/i.exec(String(s ?? ""));
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, "")) * (m[2] ? (/^k/i.test(m[2]) ? 1e3 : 1e5) : 1);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
}
const ordinal = (n) => { const v = n % 100; return `${n}${v >= 11 && v <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`; };
const fmtDate = (d) => new Date(d + "T00:00:00Z").toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const shortDate = (d) => new Date(d + "T00:00:00Z").toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
const ago = (iso) => {
  if (!iso) return "never";
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const pct = (a, b) => (b > 0 ? Math.max(0, Math.min(100, Math.round((a / b) * 100))) : 0);
const barClass = (spent, limit, warnAt = 0.8) => (spent > limit ? "bad" : spent >= limit * warnAt ? "warn" : "");
const SOURCE = { gmail: "email", sms: "SMS", statement: "statement", manual: "manual" };

class AuthError extends Error {}
async function api(path, opts = {}) {
  const init = { method: opts.method ?? "GET", credentials: "same-origin", headers: {} };
  if (init.method !== "GET") init.headers["x-pw"] = "1";
  if (opts.json !== undefined) { init.headers["content-type"] = "application/json"; init.body = JSON.stringify(opts.json); }
  if (opts.body !== undefined) init.body = opts.body;
  const res = await fetch(path, init);
  if (res.status === 401) throw new AuthError();
  const data = await res.json().catch(() => ({}));
  if (!res.ok && !opts.allowError) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
function toast(msg) {
  const t = document.createElement("div");
  t.className = "toast"; t.setAttribute("role", "status"); t.textContent = msg;
  document.body.append(t); setTimeout(() => t.remove(), 2800);
}
function openSheet(html) { $("#sheet-body").innerHTML = html; if (!sheet.open) sheet.showModal(); }
function closeSheet() { if (sheet.open) sheet.close(); }
sheet.addEventListener("click", (e) => { if (e.target === sheet || e.target.closest("[data-close]")) closeSheet(); });
async function getMeta(force = false) { if (!meta || force) meta = await api("/api/meta"); return meta; }

// ---------- sign-in: Face ID / Touch ID (passkeys) ----------
const b64uToBytes = (str) => { const t = str.replace(/-/g, "+").replace(/_/g, "/"); return Uint8Array.from(atob(t + "===".slice((t.length + 3) % 4)), (c) => c.charCodeAt(0)); };
const bytesToB64u = (b) => { let x = ""; for (const c of new Uint8Array(b)) x += String.fromCharCode(c); return btoa(x).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const standalone = () => window.navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const pairToken = () => /^#\/pair\?t=([0-9a-f]{64})/.exec(location.hash)?.[1] ?? null;

async function authPost(path, body) {
  const r = await fetch(path, { method: "POST", credentials: "same-origin", headers: { "x-pw": "1", "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}
// Options are fetched before the tap: Safari only shows Face ID if it's asked straight from the tap.
let authOpts = null;
async function prepAuth(kind, token) {
  try { authOpts = { kind, token, at: Date.now(), opts: await authPost(`/auth/passkey/${kind}/options`, token ? { token } : {}) }; }
  catch (e) { authOpts = { kind, token, at: 0, error: e.message }; }
  return authOpts;
}
const freshOpts = (kind, token) => authOpts && authOpts.kind === kind && authOpts.token === token && authOpts.opts && Date.now() - authOpts.at < 240_000 ? authOpts.opts : null;

async function registerPasskey(token, o) {
  const cred = await navigator.credentials.create({ publicKey: { ...o, challenge: b64uToBytes(o.challenge), user: { ...o.user, id: b64uToBytes(o.user.id) },
    excludeCredentials: o.excludeCredentials.map((c) => ({ ...c, id: b64uToBytes(c.id) })) } });
  await authPost("/auth/passkey/register/verify", { token, credential: { id: cred.id, rawId: bytesToB64u(cred.rawId), type: cred.type,
    response: { clientDataJSON: bytesToB64u(cred.response.clientDataJSON), attestationObject: bytesToB64u(cred.response.attestationObject) } } });
}
async function loginPasskey(o) {
  const cred = await navigator.credentials.get({ publicKey: { ...o, challenge: b64uToBytes(o.challenge), allowCredentials: [] } });
  await authPost("/auth/passkey/login/verify", { id: cred.id, rawId: bytesToB64u(cred.rawId), type: cred.type, response: {
    clientDataJSON: bytesToB64u(cred.response.clientDataJSON), authenticatorData: bytesToB64u(cred.response.authenticatorData),
    signature: bytesToB64u(cred.response.signature), userHandle: cred.response.userHandle ? bytesToB64u(cred.response.userHandle) : null } });
}
const passkeyError = (e) => e?.name === "NotAllowedError" ? "Cancelled or timed out — tap the button to try again."
  : e?.name === "InvalidStateError" ? "This device already has a Paisa Watch passkey — use Sign in with Face ID." : (e?.message || "Something went wrong.");

function renderLogin(token = pairToken()) {
  document.body.classList.add("signed-out");
  $("#title").textContent = "Paisa Watch";
  if (!window.PublicKeyCredential) {
    view.innerHTML = `<div class="card center"><h2>Sign in</h2><p>Face ID sign-in needs Safari on iOS 16 or later (or a recent Chrome, Edge or Safari on a computer).</p></div>`;
    return;
  }
  const kind = token ? "register" : "login";
  view.innerHTML = token
    ? `<div class="card center"><h2>Set up Face ID</h2>
        <p>This links Face ID on this ${isIOS() ? "iPhone" : "device"} to your Paisa Watch. You'll use it instead of a password.</p>
        <button class="primary" id="pk-go" disabled>Set up Face ID</button><p id="login-msg" class="small"></p>
        <p class="muted small">This setup link works once and expires soon.</p></div>`
    : `<div class="card center"><h2>Sign in</h2>
        <button class="primary" id="pk-go" disabled>Sign in with Face ID</button><p id="login-msg" class="small"></p>
        <p class="muted small">New phone? Run <b>npm run pair</b> on your computer, or open More → Add a device on a phone that's already signed in.</p></div>`;
  prepAuth(kind, token).then((a) => {
    const b = $("#pk-go"); if (!b) return;
    b.disabled = false;
    if (a.error) $("#login-msg").textContent = a.error === "no_passkeys" ? "Face ID isn't set up yet. Run npm run pair on your computer to get a setup link." : a.error;
  });
  $("#pk-go").onclick = async () => {
    const btn = $("#pk-go"); btn.disabled = true; $("#login-msg").textContent = "";
    try {
      const o = freshOpts(kind, token) ?? (await prepAuth(kind, token)).opts;
      if (!o) throw new Error(authOpts?.error === "no_passkeys" ? "Face ID isn't set up yet. Run npm run pair on your computer." : authOpts?.error || "Couldn't start");
      authOpts = null;
      if (token) await registerPasskey(token, o); else await loginPasskey(o);
      afterSignIn(!!token);
    } catch (e) { $("#login-msg").textContent = passkeyError(e); btn.disabled = false; prepAuth(kind, token); }
  };
}

function afterSignIn(justPaired) {
  document.body.classList.remove("signed-out");
  history.replaceState(null, "", "/#/"); // drop the one-time token from the address bar
  if (justPaired && isIOS() && !standalone()) {
    view.innerHTML = `<div class="card"><h2>Face ID is set up ✅</h2>
      <p><b>Now add Paisa to your Home Screen</b> — iPhone notifications only work from there:</p>
      <ol class="small"><li>Tap the <b>Share</b> button in Safari (square with an arrow).</li><li>Choose <b>Add to Home Screen</b> → Add.</li>
      <li>Open <b>Paisa</b> from your Home Screen and tap <b>Sign in with Face ID</b>.</li><li>Tap <b>Turn on notifications</b>.</li></ol>
      <div class="actions"><button class="secondary" id="go-home">Open the dashboard here instead</button></div></div>`;
    $("#go-home").onclick = () => route();
    return;
  }
  if (standalone() && "Notification" in window && Notification.permission === "default") return renderNotifyPrompt();
  // iPhone can silently expire a push subscription; re-register on every open so alerts keep arriving.
  if ("Notification" in window && Notification.permission === "granted") enablePush().catch(() => {});
  route();
}

// ---------- notifications ----------
async function enablePush() {
  if (!("Notification" in window) || !("PushManager" in window) || !("serviceWorker" in navigator)) {
    throw new Error(isIOS() && !standalone() ? "On iPhone, notifications only work in the Home Screen app: Share → Add to Home Screen, then open Paisa from there." : "This browser can't receive notifications.");
  }
  const perm = await Notification.requestPermission(); // first, while the tap still counts
  if (perm !== "granted") throw new Error("Notifications are blocked. Turn them on in iPhone Settings → Notifications → Paisa.");
  const { publicKey } = await api("/api/push/key");
  if (!publicKey) throw new Error("Notifications aren't set up on the server yet — re-run npm run setup on your computer.");
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  const current = sub?.options?.applicationServerKey;
  if (sub && current && bytesToB64u(current) !== publicKey) { await sub.unsubscribe(); sub = null; }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(publicKey) });
  await api("/api/push/subscribe", { method: "POST", json: sub.toJSON() });
}

function renderNotifyPrompt() {
  view.innerHTML = `<div class="card center"><h2>Turn on notifications</h2>
    <p>A ping for each payment, a loud alert for <b>every</b> payment once you're over your plan, bill reminders and a 10 pm summary.</p>
    <button class="primary" id="np-on">Turn on notifications</button><p id="np-msg" class="small"></p>
    <p><a href="#/" id="np-skip" class="small">Not now</a></p></div>`;
  $("#np-on").onclick = async () => {
    $("#np-on").disabled = true;
    try { await enablePush(); toast("Notifications on"); await api("/api/push/test", { method: "POST", allowError: true }); route(); }
    catch (e) { $("#np-msg").textContent = e.message; $("#np-on").disabled = false; }
  };
  $("#np-skip").onclick = (e) => { e.preventDefault(); route(); };
}

// ---------- home ----------
async function renderHome() {
  const [{ summary: s, sources, investments: inv }, goals] = await Promise.all([api("/api/summary"), api("/api/goals")]);
  const stale = sources.filter((x) => x.state === "stale" || x.state === "error");
  $("#banner").textContent = stale.length ? `⚠️ ${stale.map((x) => x.source).join(", ")} ${stale.length > 1 ? "are" : "is"} not syncing — totals may be incomplete. See More → Status.` : "";
  setBadge(s.openReview);
  const dueBills = s.bills.filter((b) => !b.paidTxnId && b.counts_in_limit);
  const neg = s.safeToSpendPaise < 0;
  const projOver = s.projectedPaise !== null && s.projectedPaise > s.limitPaise;
  view.innerHTML = `
    <section class="card hero" aria-label="Safe to spend">
      <div class="label">Safe to spend · cycle ${esc(s.cycle.label)}</div>
      <div class="big ${neg ? "neg" : ""}">${neg ? `${rupees(-s.safeToSpendPaise)} short` : rupees(s.safeToSpendPaise)}</div>
      <div class="sub">${neg ? "Bills still due aren't covered by your plan." : `~${rupees(s.dailyAllowancePaise)} a day for ${s.daysLeft} day${s.daysLeft === 1 ? "" : "s"}`}</div>
      <div class="bar ${barClass(s.outflowPaise, s.limitPaise, 0.9)}" role="img" aria-label="${pct(s.outflowPaise, s.limitPaise)}% of plan spent"><i data-w="${pct(s.outflowPaise, s.limitPaise)}"></i></div>
      <div class="small muted">Spent ${rupees(s.outflowPaise)} of ${rupees(s.limitPaise)} plan</div>
      <details><summary class="small">How this is calculated</summary>
        <div class="formula">
          <span>Plan for this cycle</span><span class="amount">${rupees(s.limitPaise)}</span>
          <span>− Spent so far</span><span class="amount">${rupees(s.outflowPaise)}</span>
          <span>− Bills still due</span><span class="amount">${rupees(s.unpaidBillsPaise)}</span>
          <span>− Buffer</span><span class="amount">${rupees(s.bufferPaise)}</span>
          <span class="total">= Safe to spend</span><span class="amount total">${rupees(s.safeToSpendPaise)}</span>
        </div>
        <p class="small muted">Spent = purchases + EMIs − refunds. Card bill payments, transfers between your accounts and investments are not spending.</p>
      </details>
    </section>
    ${s.projectedPaise !== null ? `<section class="card"><h2>Pace</h2><div class="row"><span>At this pace, by ${esc(shortDate(s.cycle.end))}</span><span class="amount ${projOver ? "bad-text" : "good-text"}">~${rupees(s.projectedPaise)}</span></div><p class="small muted">Estimate: spending so far + bills due + your everyday pace for the remaining days.</p></section>` : ""}
    ${s.openReview ? `<a class="card link-card" href="#/review"><b>${s.openReview} item${s.openReview > 1 ? "s" : ""} to review</b> <span class="muted">— duplicates, unknown payments →</span></a>` : ""}
    <section class="card"><h2>Bills this cycle</h2>
      ${s.bills.length ? s.bills.map((b) => `<div class="row"><span>${b.paidTxnId ? "✅" : "⏳"} ${esc(b.name)}${b.due_day ? ` <span class="muted small">~${ordinal(b.due_day)}</span>` : ""}${b.counts_in_limit ? "" : ' <span class="tag">savings</span>'}</span><span class="amount">${rupees(b.paidPaise ?? b.amount_paise)}</span></div>`).join("")
        + (dueBills.length ? `<div class="small muted">Still due: ${rupees(s.unpaidBillsPaise)}</div>` : "")
        : `<p class="muted small">No bills tracked. Add rent, EMIs and subscriptions in <a href="#/budget">Plan</a> so they're set aside.</p>`}
    </section>
    ${s.caps.length ? `<section class="card"><h2>Category caps</h2>${s.caps.map((c) => `
      <div><div class="row"><span>${esc(c.category)}</span><span class="amount">${rupees(c.spentPaise)} <span class="muted small">/ ${rupees(c.limitPaise)}</span></span></div>
      <div class="bar ${barClass(c.spentPaise, c.limitPaise)}"><i data-w="${pct(c.spentPaise, c.limitPaise)}"></i></div></div>`).join("")}</section>` : ""}
    ${inv && inv.byFund.length ? `<section class="card"><h2>Invested this cycle</h2>
      <div class="row"><span><b>Mutual fund purchases</b><br><span class="small muted">From fund-house and INDmoney emails</span></span><span class="amount good-text">${rupees(inv.totalPaise)}</span></div>
      ${inv.byFund.map((f) => `<div class="row"><span>${esc(f.fund)}<br><span class="small muted">${f.count} purchase${f.count > 1 ? "s" : ""} · last ${esc(shortDate(f.lastDate))}</span></span><span class="amount">${f.paise ? rupees(f.paise) : "—"}</span></div>`).join("")}
      ${inv.unknownAmount ? `<p class="small muted">${inv.unknownAmount} purchase(s) without an amount in the email yet.</p>` : ""}</section>` : ""}
    <section class="card"><h2>Where it went</h2>
      ${s.byCategory.filter((c) => c.paise > 0).slice(0, 8).map((c) => `
        <a class="row link-row" href="#/txns?category=${encodeURIComponent(c.category)}&from=${s.cycle.start}&to=${s.cycle.end}">
          <span>${esc(c.category)} <span class="muted small">${c.count}</span></span><span class="amount">${rupees(c.paise)}</span></a>`).join("") || '<p class="muted small">No spending yet this cycle.</p>'}
    </section>
    ${goals.items.length ? `<a class="card link-card" href="#/budget"><h2>Goals</h2>${goals.items.map((g) => `
      <div><div class="row"><span>${esc(g.name)}</span><span class="amount">${g.pct}% <span class="muted small">${rupees(g.progressPaise)} / ${rupees(g.target_paise)}</span></span></div>
      <div class="bar"><i data-w="${g.pct}"></i></div></div>`).join("")}</a>` : ""}
    ${s.incomePaise ? `<section class="card"><h2>Income & savings</h2>
      <div class="row"><span>Income</span><span class="amount">${rupees(s.incomePaise)}</span></div>
      <div class="row"><span>Kept so far (income − spent)</span><span class="amount">${rupees(s.incomePaise - s.outflowPaise)}</span></div>
      ${s.investedPaise ? `<div class="row"><span>Invested</span><span class="amount">${rupees(s.investedPaise)}</span></div>` : ""}</section>` : ""}`;
}

/** Bar widths are set through the DOM (allowed by the CSP), never via inline style attributes. */
function applyWidths(root = document) {
  root.querySelectorAll("[data-w]").forEach((el) => el.style.setProperty("width", `${Math.max(0, Math.min(100, Number(el.dataset.w) || 0))}%`));
}

function setBadge(n) { const b = $("#review-badge"); b.hidden = !n; b.textContent = n > 99 ? "99+" : String(n || ""); }

// ---------- transactions ----------
let txnState = { params: new URLSearchParams(), items: [], next: null };

async function renderTxns(query) {
  const m = await getMeta();
  txnState = { params: new URLSearchParams(query), items: [], next: null };
  const p = txnState.params;
  const accounts = m.accounts.map((a) => `<option value="${esc(a.id)}" ${p.get("account") === a.id ? "selected" : ""}>${esc(a.id)}</option>`).join("");
  const cats = m.categories.map((c) => `<option ${p.get("category") === c ? "selected" : ""}>${esc(c)}</option>`).join("");
  view.classList.add("view-txns");
  view.innerHTML = `
    <div class="toolbar">
      <input type="search" id="q" placeholder="Search merchant or UPI ref" value="${esc(p.get("q") ?? "")}" aria-label="Search">
      <select id="f-account" aria-label="Account"><option value="">All accounts</option>${accounts}</select>
      <select id="f-category" aria-label="Category"><option value="">All categories</option>${cats}</select>
    </div>
    <div class="chips" role="group" aria-label="Quick filters" >
      <button class="chip" data-range="cycle" aria-pressed="false">This cycle</button>
      <button class="chip" data-range="30" aria-pressed="false">30 days</button>
      <button class="chip" data-range="all" aria-pressed="${!p.get("from")}">All</button>
      <button class="chip" id="f-review" aria-pressed="${p.get("review") === "1"}">Needs review</button>
      <button class="chip" id="f-void" aria-pressed="${p.get("status") === "void"}">Removed</button>
    </div>
    <p id="totals" class="small muted" aria-live="polite"></p>
    <div id="list" class="card" ></div>
    <div class="center"><button id="more" class="secondary" hidden>Load more</button></div>
    <button class="fab" id="add" aria-label="Add a payment manually">+</button>`;
  const apply = () => { location.hash = `#/txns?${txnState.params.toString()}`; };
  let t;
  $("#q").oninput = (e) => { clearTimeout(t); t = setTimeout(() => { setParam("q", e.target.value.trim()); apply(); }, 400); };
  $("#f-account").onchange = (e) => { setParam("account", e.target.value); apply(); };
  $("#f-category").onchange = (e) => { setParam("category", e.target.value); apply(); };
  $("#f-review").onclick = () => { setParam("review", p.get("review") === "1" ? "" : "1"); apply(); };
  $("#f-void").onclick = () => { setParam("status", p.get("status") === "void" ? "" : "void"); apply(); };
  view.querySelectorAll("[data-range]").forEach((b) => (b.onclick = async () => {
    const r = b.dataset.range;
    if (r === "all") { setParam("from", ""); setParam("to", ""); }
    else if (r === "30") { setParam("from", new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10)); setParam("to", ""); }
    else { const { summary } = await api("/api/summary"); setParam("from", summary.cycle.start); setParam("to", summary.cycle.end); }
    apply();
  }));
  $("#more").onclick = () => loadTxns(true);
  $("#add").onclick = openAddSheet;
  await loadTxns(false);
}
function setParam(k, v) { if (v) txnState.params.set(k, v); else txnState.params.delete(k); }

async function loadTxns(append) {
  const qs = new URLSearchParams(txnState.params);
  if (append && txnState.next) qs.set("cursor", txnState.next);
  const r = await api(`/api/transactions?${qs}`);
  txnState.items = append ? [...txnState.items, ...r.items] : r.items;
  txnState.next = r.nextCursor;
  if (r.totals) $("#totals").textContent = `${r.totals.count} transaction${r.totals.count === 1 ? "" : "s"} · net spending ${rupees(r.totals.outflowPaise)}`;
  let lastDay = "";
  $("#list").innerHTML = txnState.items.length ? txnState.items.map((t) => {
    const day = t.txn_date !== lastDay ? `<div class="day">${esc(fmtDate(t.txn_date))}</div>` : "";
    lastDay = t.txn_date;
    const credit = t.direction === "credit";
    const status = t.needs_review ? "review" : t.status;
    return `${day}<div class="txn ${t.status === "void" ? "void" : ""}" data-id="${esc(t.id)}" role="button" tabindex="0">
      <span class="m">${esc(t.merchant ?? "Unknown payee")}</span>
      <span class="amount ${credit ? "credit" : ""}">${credit ? "+" : ""}${rupees(t.amount_paise)}</span>
      <span class="meta"><span class="dot ${esc(status)}" title="${esc(status)}"></span>${esc(t.category)} · ${esc(t.account_id)}${(t.sources ?? "").split(",").filter(Boolean).map((s) => `<span class="tag">${esc(SOURCE[s] ?? s)}</span>`).join("")}</span>
    </div>`;
  }).join("") : '<div class="empty">No transactions match.</div>';
  $("#more").hidden = !txnState.next;
  $("#list").querySelectorAll(".txn").forEach((el) => {
    el.onclick = () => openTxn(el.dataset.id);
    el.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openTxn(el.dataset.id); } };
  });
}

function categoryOptions(selected) {
  return meta.menu.map((c) => `<option value="${c.index}" ${c.category === selected ? "selected" : ""}>${esc(c.label)}</option>`).join("");
}

async function openTxn(id) {
  await getMeta();
  const { transaction: t, sources, audit, reviews } = await api(`/api/transactions/${encodeURIComponent(id)}`);
  const notes = (() => { try { return t.notes && t.notes.startsWith("{") ? JSON.parse(t.notes) : null; } catch { return null; } })();
  const isVoid = t.status === "void";
  openSheet(`
    <div class="sheet-head"><h2 id="sheet-title">${t.direction === "credit" ? "+" : ""}${rupees(t.amount_paise)}</h2><button class="icon-btn" data-close aria-label="Close">✕</button></div>
    <p><b>${esc(t.merchant ?? "Unknown payee")}</b><br><span class="muted small">${esc(fmtDate(t.txn_date))}${t.txn_time ? ` · ${esc(t.txn_time)}` : ""} · ${esc(t.account_id)} · ${esc(t.kind.replace("_", " "))} · ${esc(t.status)}</span></p>
    ${reviews.length ? `<p class="pill warn">Needs review: ${reviews.map((r) => esc(r.reason.replace(/_/g, " "))).join(", ")}</p>` : ""}
    ${isVoid ? "" : `<label for="cat">Category</label>
    <select id="cat" class="full"><option value="">${esc(t.category)} (current)</option>${categoryOptions(null)}</select>
    <label class="inline"><input type="checkbox" id="always"> Always use this for ${esc(t.merchant ?? "this payee")}</label>
    <label for="merchant">Payee name</label><input id="merchant" value="${esc(t.merchant ?? "")}" maxlength="80">
    <label for="note">Note</label><input id="note" value="${esc(notes ? "" : t.notes ?? "")}" maxlength="500" placeholder="Optional">
    <div class="actions"><button class="primary" id="save">Save</button></div>`}
    <details><summary>Where this came from (${sources.length})</summary>
      ${sources.map((s) => `<div class="small"><b>${esc(SOURCE[s.source] ?? s.source)}</b> · ${esc(s.match_type)} · ${esc(s.received_at?.slice(0, 16).replace("T", " "))}
        ${s.body ? `<pre class="raw">${esc(s.body)}</pre>` : ""}</div>`).join("")}
    </details>
    ${audit.length ? `<details><summary>History</summary>${audit.map((a) => `<div class="small muted">${esc(a.at.slice(0, 16).replace("T", " "))} · ${esc(a.action.replace(/_/g, " "))} · ${esc(a.actor)}</div>`).join("")}</details>` : ""}
    <div class="actions">
      ${isVoid ? (notes?.merged_into ? `<button class="secondary" id="unmerge">Undo merge</button>` : `<button class="secondary" id="restore">Restore</button>`) : `<button class="danger" id="void">Remove from totals</button>`}
    </div>`);
  const post = (path, json) => api(`/api/transactions/${encodeURIComponent(id)}/${path}`, { method: "POST", json });
  const done = async (msg) => { toast(msg); closeSheet(); if (location.hash.startsWith("#/txns")) await loadTxns(false); };
  if (!isVoid) {
    $("#save").onclick = async () => {
      const idx = $("#cat").value;
      if (idx !== "") {
        const r = await post("category", { index: Number(idx), always: $("#always").checked });
        if (r.rule?.applied) toast(`Rule saved · applied to ${r.rule.applied} more`);
      }
      if ($("#merchant").value.trim() && $("#merchant").value.trim() !== (t.merchant ?? "")) await post("merchant", { value: $("#merchant").value });
      if ($("#note").value.trim() !== (notes ? "" : t.notes ?? "")) await post("note", { value: $("#note").value });
      await done("Saved");
    };
    $("#void").onclick = async () => {
      if (!confirm(`Remove ${rupees(t.amount_paise)} at ${t.merchant ?? "this payee"} from all totals? You can restore it later.`)) return;
      await post("void", { confirm: true }); await done("Removed from totals");
    };
  } else if ($("#restore")) $("#restore").onclick = async () => { await post("restore"); await done("Restored"); };
  else if ($("#unmerge")) $("#unmerge").onclick = async () => { await post("unmerge"); await done("Merge undone"); };
}

function openAddSheet() {
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  openSheet(`
    <div class="sheet-head"><h2 id="sheet-title">Add a payment</h2><button class="icon-btn" data-close aria-label="Close">✕</button></div>
    <p class="small muted">For cash or anything the bank alerts missed. Card and UPI payments are added automatically.</p>
    <label for="m-amount">Amount (₹)</label><input id="m-amount" inputmode="decimal" placeholder="250" required>
    <label for="m-merchant">Paid to / received from</label><input id="m-merchant" maxlength="80" required>
    <label for="m-date">Date</label><input id="m-date" type="date" value="${today}" max="${today}">
    <label for="m-dir">Type</label><select id="m-dir" class="full"><option value="debit">Money out</option><option value="credit">Money in</option></select>
    <label for="m-cat">Category</label><select id="m-cat" class="full"><option value="">Uncategorised</option>${categoryOptions(null)}</select>
    <p id="m-err" class="small bad-text"></p>
    <div class="actions"><button class="primary" id="m-save">Add</button></div>`);
  $("#m-save").onclick = async () => {
    const amountPaise = toPaise($("#m-amount").value);
    const merchant = $("#m-merchant").value.trim();
    if (!amountPaise || !merchant) { $("#m-err").textContent = "Enter an amount and who it was paid to."; return; }
    await api("/api/transactions", { method: "POST", json: { amountPaise, merchant, date: $("#m-date").value, direction: $("#m-dir").value,
      menuIndex: $("#m-cat").value === "" ? undefined : Number($("#m-cat").value) } });
    toast("Added"); closeSheet(); if (location.hash.startsWith("#/txns")) await loadTxns(false);
  };
}

// ---------- plan: limit, buffer, caps, bills ----------
async function renderBudget() {
  const [m, { summary: s }, bills, goals] = await Promise.all([getMeta(true), api("/api/summary"), api("/api/bills"), api("/api/goals")]);
  view.innerHTML = `
    <section class="card"><h2>Your plan per salary cycle</h2>
      <label for="limit">Spending plan (bills + everyday), ₹</label><input id="limit" inputmode="decimal" value="${m.settings.cycleLimitPaise / 100}">
      <label for="buffer">Buffer held back, ₹</label><input id="buffer" inputmode="decimal" value="${m.settings.bufferPaise / 100}">
      <div class="actions"><button class="primary" id="save-plan">Save plan</button></div>
    </section>
    <section class="card"><h2>Category caps</h2>
      ${s.caps.map((c) => `<div><div class="row"><span>${esc(c.category)}</span><span class="amount">${rupees(c.spentPaise)} <span class="muted small">/ ${rupees(c.limitPaise)}</span> <button class="icon-btn" data-delcap="${esc(c.category)}" aria-label="Remove cap for ${esc(c.category)}">✕</button></span></div>
        <div class="bar ${barClass(c.spentPaise, c.limitPaise)}"><i data-w="${pct(c.spentPaise, c.limitPaise)}"></i></div></div>`).join("") || '<p class="muted small">Caps make every payment over the limit a loud alert.</p>'}
      <label for="cap-cat">Add or change a cap</label>
      <div class="toolbar"><select id="cap-cat" class="grow">${[...new Set([...m.menu.map((x) => x.category), ...m.categories])].filter((c) => !["Own-account transfer", "Uncategorised", "Salary", "Other income", "Credit card bill payment"].includes(c)).map((c) => `<option>${esc(c)}</option>`).join("")}</select>
      <input id="cap-amt" inputmode="decimal" placeholder="₹ per cycle" class="grow"></div>
      <div class="actions"><button class="secondary" id="save-cap">Save cap</button></div>
    </section>
    <section class="card"><h2>Bills</h2>
      ${bills.items.map((b) => `<div class="row"><span>${esc(b.name)} <span class="muted small">${b.due_day ? `~${ordinal(b.due_day)} · ` : ""}${esc(b.kind)}</span>${b.status === "proposed" ? ' <span class="pill warn">suggested</span>' : ""}</span>
        <span class="amount">${rupees(b.amount_paise)} ${b.status === "proposed" ? `<button class="secondary" data-bill="${esc(b.id)}" data-act="activate">Track</button>` : ""}<button class="icon-btn" data-bill="${esc(b.id)}" data-act="dismiss" aria-label="Stop tracking ${esc(b.name)}">✕</button></span></div>`).join("") || '<p class="muted small">Track rent, EMIs and subscriptions so they are set aside from Safe to Spend until paid.</p>'}
      <label for="bill-name">Payee as it appears on the payment</label><input id="bill-name" placeholder="e.g. LANDLORD NAME, FIBE, NETFLIX" maxlength="60">
      <div class="toolbar"><input id="bill-amt" inputmode="decimal" placeholder="₹ amount" class="grow"><input id="bill-day" inputmode="numeric" placeholder="Day (1–31)" class="grow"></div>
      <div class="actions"><button class="secondary" id="add-bill">Add bill</button></div>
    </section>
    <section class="card"><h2>Savings goals</h2>
      ${goals.items.map((g) => `<div class="goal" data-goal="${esc(g.id)}">
        <div class="row"><span><b>${esc(g.name)}</b><br><span class="small muted">${g.target_date ? `by ${esc(shortDate(g.target_date))} ${esc(g.target_date.slice(0, 4))}` : "no deadline"}${g.monthlyNeededPaise !== null ? ` · ~${rupees(g.monthlyNeededPaise)}/month needed` : ""}</span></span>
          <span class="amount">${rupees(g.progressPaise)} <span class="muted small">/ ${rupees(g.target_paise)}</span></span></div>
        <div class="bar"><i data-w="${g.pct}"></i></div>
        <details><summary class="small">Update</summary>
          <label for="gs-${esc(g.id)}">Already saved (outside tracked payments), ₹</label><input id="gs-${esc(g.id)}" data-gsaved inputmode="decimal" value="${g.saved_paise / 100}">
          <label for="gp-${esc(g.id)}">Count investments/transfers to this payee</label><input id="gp-${esc(g.id)}" data-gpattern value="${esc(g.pattern ?? "")}" placeholder="e.g. ZERODHA, GROWW, your savings a/c name" maxlength="60">
          ${g.contributedPaise ? `<p class="small muted">${rupees(g.contributedPaise)} counted from payments since the goal was set.</p>` : ""}
          <div class="actions"><button class="secondary" data-gsave>Save</button><button class="danger" data-garchive>Remove goal</button></div>
        </details></div>`).join("") || '<p class="muted small">e.g. an emergency fund of 6 months of costs. Progress counts investments or transfers to a payee you choose — nothing is guessed.</p>'}
      <label for="goal-name">New goal</label><input id="goal-name" placeholder="Emergency fund" maxlength="60">
      <div class="toolbar"><input id="goal-amt" inputmode="decimal" placeholder="Target ₹" class="grow"><input id="goal-date" type="month" class="grow" aria-label="Target month"></div>
      <div class="actions"><button class="secondary" id="add-goal">Add goal</button></div>
    </section>`;
  applyWidths(view);
  $("#add-goal").onclick = async () => {
    const a = toPaise($("#goal-amt").value);
    if (!$("#goal-name").value.trim() || !a) return toast("Enter a name and a target amount");
    const r = await api("/api/goals", { method: "POST", allowError: true, json: { name: $("#goal-name").value.trim(), targetPaise: a, targetDate: $("#goal-date").value || undefined } });
    if (!r.ok) return toast("Check the target month — it must be in the future");
    toast("Goal added"); renderBudget();
  };
  view.querySelectorAll("[data-goal]").forEach((g) => {
    g.querySelector("[data-gsave]").onclick = async () => {
      const v = g.querySelector("[data-gsaved]").value.trim();
      const vRaw = v.replace(/[₹,\s]/g, ""); // "", "0", "0.00", "₹0" all mean nothing saved yet
      const saved = vRaw === "" || (/^(\d+\.?\d*|\.\d+)$/.test(vRaw) && Number(vRaw) === 0) ? 0 : toPaise(v);
      if (saved === null) return toast("Enter a valid amount");
      await api(`/api/goals/${encodeURIComponent(g.dataset.goal)}`, { method: "POST", json: { savedPaise: saved, pattern: g.querySelector("[data-gpattern]").value } });
      toast("Goal updated"); renderBudget();
    };
    g.querySelector("[data-garchive]").onclick = async () => {
      if (!confirm("Remove this goal?")) return;
      await api(`/api/goals/${encodeURIComponent(g.dataset.goal)}`, { method: "POST", json: { archive: true } }); renderBudget();
    };
  });
  $("#save-plan").onclick = async () => {
    const bufRaw = $("#buffer").value.replace(/[₹,\s]/g, ""); // "0", "0.00", "₹0" all mean no buffer
    const l = toPaise($("#limit").value), b = /^(\d+\.?\d*|\.\d+)$/.test(bufRaw) && Number(bufRaw) === 0 ? 0 : toPaise($("#buffer").value);
    if (!l || b === null) return toast("Enter valid amounts");
    await api("/api/settings", { method: "POST", json: { cycleLimitPaise: l, bufferPaise: b } }); toast("Plan saved"); renderBudget();
  };
  $("#save-cap").onclick = async () => {
    const a = toPaise($("#cap-amt").value); if (!a) return toast("Enter a cap amount");
    await api("/api/caps", { method: "POST", json: { category: $("#cap-cat").value, limitPaise: a } }); toast("Cap saved"); renderBudget();
  };
  view.querySelectorAll("[data-delcap]").forEach((b) => (b.onclick = async () => {
    await api("/api/caps/delete", { method: "POST", json: { category: b.dataset.delcap } }); toast("Cap removed"); renderBudget();
  }));
  $("#add-bill").onclick = async () => {
    const a = toPaise($("#bill-amt").value), day = $("#bill-day").value.trim() ? Number($("#bill-day").value) : null;
    if (!$("#bill-name").value.trim() || !a || (day !== null && !(day >= 1 && day <= 31))) return toast("Enter payee, amount and an optional day 1–31");
    await api("/api/bills", { method: "POST", json: { name: $("#bill-name").value.trim(), amountPaise: a, dueDay: day } }); toast("Bill added"); renderBudget();
  };
  view.querySelectorAll("[data-bill]").forEach((b) => (b.onclick = async () => {
    await api(`/api/bills/${encodeURIComponent(b.dataset.bill)}/${b.dataset.act}`, { method: "POST" }); renderBudget();
  }));
}

// ---------- review ----------
const REASON = { uncategorised: "What was this?", possible_duplicate: "Possible duplicate", not_in_statement: "Not in the bank statement", possible_self_transfer: "Transfer between your accounts?" };
async function renderReview() {
  await getMeta();
  const { items } = await api("/api/review");
  setBadge(items.length);
  view.innerHTML = items.length ? items.map((r) => `
    <section class="card" data-review="${esc(r.id)}">
      <h2>${esc(REASON[r.reason] ?? r.reason)}</h2>
      <div class="row"><span>${esc(r.merchant ?? "Unknown payee")}<br><span class="small muted">${esc(fmtDate(r.txn_date))} · ${esc(r.account_id)}</span></span><span class="amount">${rupees(r.amount_paise)}</span></div>
      ${r.cand_id ? `<p class="small muted">${r.reason === "possible_duplicate" ? "Looks like" : "Matches"}: ${esc(r.cand_merchant ?? "unknown")} · ${esc(shortDate(r.cand_date))} · ${rupees(r.cand_amount)}</p>` : ""}
      <div class="actions">${{
        uncategorised: `<select data-cat="${esc(r.txn_id)}" aria-label="Category" class="grow"><option value="">Choose category…</option>${categoryOptions(null)}</select>`,
        possible_duplicate: `<button class="primary" data-act="merge">Same payment — merge</button><button class="secondary" data-act="keep">Different — keep both</button>`,
        not_in_statement: `<button class="secondary" data-act="keep">It happened — keep</button><button class="danger" data-act="void">Didn't happen — remove</button>`,
        possible_self_transfer: `<button class="primary" data-act="transfer">Yes, my own transfer</button><button class="secondary" data-act="keep">No — real spending</button>`,
      }[r.reason] ?? `<button class="secondary" data-act="keep">OK</button>`}</div>
    </section>`).join("") : '<div class="empty">Nothing to review. 🎉</div>';
  view.querySelectorAll("[data-review]").forEach((card) => {
    card.querySelectorAll("[data-act]").forEach((b) => (b.onclick = async () => {
      b.disabled = true;
      await api(`/api/review/${encodeURIComponent(card.dataset.review)}/${b.dataset.act}`, { method: "POST" });
      card.remove(); toast("Done"); setBadge(view.querySelectorAll("[data-review]").length);
    }));
    const sel = card.querySelector("[data-cat]");
    if (sel) sel.onchange = async () => {
      if (sel.value === "") return;
      await api(`/api/transactions/${encodeURIComponent(sel.dataset.cat)}/category`, { method: "POST", json: { index: Number(sel.value) } });
      card.remove(); toast("Categorised"); setBadge(view.querySelectorAll("[data-review]").length);
    };
  });
}

// ---------- more: import, status, data ----------
async function renderMore() {
  const [m, st, imports, docs, dev] = await Promise.all([getMeta(true), api("/api/status"), api("/api/imports"), api("/api/documents"), api("/api/devices")]);
  const perm = "Notification" in window ? Notification.permission : "unsupported";
  const icon = { ok: "✅", stale: "⚠️", never: "⚪", error: "❌" };
  view.innerHTML = `
    <section class="card"><h2>Import a statement</h2>
      ${docs.items.length ? `<p class="small"><b>Waiting to import</b></p>${docs.items.map((x) => `<div class="row"><span>📄 ${esc(x.file_name ?? "statement.pdf")}<br><span class="small muted">${x.source === "gmail" ? "from email" : "sent to Telegram"} · ${esc(x.received_at.slice(0, 10))}</span></span>
        <span class="amount"><button class="secondary" data-doc="${esc(x.id)}" data-name="${esc(x.file_name ?? "statement.pdf")}">Import</button><button class="icon-btn" data-dismiss="${esc(x.id)}" aria-label="Dismiss ${esc(x.file_name ?? "statement")}">✕</button></span></div>`).join("")}` : ""}
      <p class="small muted">PDF, CSV or the .xls download from net banking. PDFs are read on this device — a password, if any, never leaves it. You'll see a preview before anything is saved.</p>
      <input type="file" id="file" accept=".pdf,.csv,.tsv,.txt,.xls,application/pdf,text/csv" aria-label="Statement file">
      <div id="pdf-pass-box" hidden>
        <label for="pdf-pass">PDF password</label>
        <input type="password" id="pdf-pass" autocomplete="off" autocapitalize="off" spellcheck="false">
        <p id="pdf-pass-msg" class="small muted">Used only here to open the file. Not saved, not sent.</p>
      </div>
      <label for="imp-acct">Account (if not detected)</label>
      <select id="imp-acct" class="full"><option value="">Detect automatically</option>${m.accounts.filter((a) => a.id !== "cash").map((a) => `<option>${esc(a.id)}</option>`).join("")}</select>
      <div class="actions"><button class="primary" id="upload">Preview</button></div>
      <div id="import-result" aria-live="polite"></div>
    </section>
    <section class="card"><h2>Status</h2>
      ${st.sources.map((s) => `<div class="row"><span>${icon[s.state]} ${esc(s.source)}</span><span class="small muted">last ${esc(ago(s.lastEventAt ?? s.lastSeenAt))}</span></div>${s.lastError ? `<p class="small bad-text">${esc(s.lastError)}</p>` : ""}`).join("")}
      ${st.failedNotifications ? `<p class="small">⚠️ ${st.failedNotifications} alert(s) failed to send.</p>` : ""}
      ${st.unparsed.length ? `<details><summary>${st.unparsed.length} message(s) couldn't be read</summary>${st.unparsed.map((u) => `<div class="small muted">${esc(u.source)} · ${esc(u.sender ?? "")} · ${esc(u.received_at.slice(0, 10))} · ${esc(u.detail ?? "")}</div>`).join("")}<div class="actions"><button id="replay">Re-read them</button></div><p id="replay-msg" class="small muted" aria-live="polite">After an app update, this tries them again. Old messages don't send alerts.</p></details>` : ""}
      <p class="small muted">SMS has no heartbeat — silence can mean no payments, or a stopped Shortcut.</p>
    </section>
    ${imports.items.length ? `<section class="card"><h2>Recent imports</h2>${imports.items.slice(0, 8).map((j) => `<div class="row"><span>${esc(j.file_name ?? "statement")}<br><span class="small muted">${esc(j.account_id ?? "?")} · ${esc(j.created_at.slice(0, 10))}</span></span><span class="pill ${j.status === "committed" ? "good" : j.status === "failed" ? "bad" : ""}">${esc(j.status)}</span></div>`).join("")}</section>` : ""}
    <section class="card"><h2>Notifications</h2>
      <p class="small">${dev.push.length ? `${dev.push.length} device(s) get notifications${dev.push.map((p) => ` · ${esc(p.user_agent ?? "device")}`).join("")}.` : "No device gets notifications yet."}
        ${perm === "granted" ? " This device: allowed." : perm === "denied" ? " This device: blocked in Settings." : ""}</p>
      ${isIOS() && !standalone() ? '<p class="small">On iPhone, add Paisa to your Home Screen first (Share → Add to Home Screen) and open it from there.</p>' : ""}
      <div class="actions"><button class="primary" id="push-on">Turn on for this device</button><button class="secondary" id="push-test">Send a test</button></div>
      <p id="push-msg" class="small"></p>
    </section>
    <section class="card"><h2>Face ID devices</h2>
      ${dev.passkeys.map((p) => `<div class="row"><span>🔑 ${esc(p.name ?? "Device")}<br><span class="small muted">added ${esc(p.created_at.slice(0, 10))}${p.last_used_at ? ` · used ${esc(ago(p.last_used_at))}` : ""}</span></span>
        <span class="amount"><button class="icon-btn" data-revoke="${esc(p.id)}" aria-label="Remove ${esc(p.name ?? "device")}">✕</button></span></div>`).join("")}
      <div class="actions"><button class="secondary" id="pair">Add a device</button></div>
      <div id="pair-out"></div>
    </section>
    <section class="card"><h2>Your data</h2>
      <div class="actions"><a class="button" href="/api/export" download>Export everything (JSON)</a></div>
      <p class="small muted">${st.activeSessions} signed-in device(s).</p>
      <div class="actions"><button class="secondary" id="logout">Sign out</button><button class="danger" id="logout-all">Sign out everywhere</button></div>
    </section>`;
  $("#file").onchange = () => { pendingImport = null; $("#pdf-pass-box").hidden = true; $("#pdf-pass").value = ""; };
  $("#upload").onclick = async () => {
    if (pendingImport) return doImport(pendingImport); // retry the same PDF with the password just typed
    const f = $("#file").files[0];
    if (!f) return toast("Choose a file first");
    if (f.size > 2 * 1024 * 1024) return toast("File is larger than 2 MB");
    await doImport({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()), docId: null });
  };
  view.querySelectorAll("[data-doc]").forEach((b) => (b.onclick = async () => {
    const res = await fetch(`/api/documents/${encodeURIComponent(b.dataset.doc)}/file`, { credentials: "same-origin" });
    if (!res.ok) return toast("That file is no longer available");
    await doImport({ name: b.dataset.name, bytes: new Uint8Array(await res.arrayBuffer()), docId: b.dataset.doc });
  }));
  view.querySelectorAll("[data-dismiss]").forEach((b) => (b.onclick = async () => {
    if (!confirm("Dismiss this statement without importing? The file will be deleted.")) return;
    await api(`/api/documents/${encodeURIComponent(b.dataset.dismiss)}/dismiss`, { method: "POST" }); renderMore();
  }));
  $("#push-on").onclick = async () => {
    $("#push-on").disabled = true;
    try { await enablePush(); $("#push-msg").textContent = "✅ Notifications are on for this device."; }
    catch (e) { $("#push-msg").textContent = e.message; }
    $("#push-on").disabled = false;
  };
  $("#push-test").onclick = async () => {
    const r = await api("/api/push/test", { method: "POST", allowError: true });
    $("#push-msg").textContent = r.status === "sent" ? "Sent — it should arrive in a few seconds." : r.status === "skipped" ? "No device gets notifications yet — tap Turn on first." : `Couldn't send: ${r.error ?? "unknown error"}`;
  };
  if ($("#replay")) $("#replay").onclick = async () => {
    $("#replay").disabled = true;
    const total = { recovered: 0, ignored: 0, still: 0 };
    try {
      let after = null;
      for (let i = 0; i < 200; i++) { // 5 per call, oldest first, until the end
        const r = await api(`/api/replay${after ? `?after=${encodeURIComponent(after)}` : ""}`, { method: "POST" });
        total.recovered += r.recovered; total.ignored += r.ignored; total.still += r.still;
        $("#replay-msg").textContent = `Recorded ${total.recovered}, skipped ${total.ignored}…`;
        if (!r.next) break;
        after = r.next;
      }
      toast(`Recorded ${total.recovered} · skipped ${total.ignored}${total.still ? ` · ${total.still} still unreadable` : ""}`);
      route();
    } catch (e) { $("#replay-msg").textContent = e.message; $("#replay").disabled = false; }
  };
  $("#pair").onclick = async () => {
    const r = await api("/api/pair", { method: "POST", allowError: true });
    if (!r.url) return toast(r.error ?? "Couldn't create a link");
    $("#pair-out").innerHTML = `<p class="small">Open this on the new device within ${r.minutes} minutes (it works once):</p>
      <input class="full" readonly id="pair-url" value="${esc(r.url)}" aria-label="Setup link"><div class="actions"><button class="secondary" id="pair-copy">Copy link</button></div>`;
    $("#pair-copy").onclick = async () => { try { await navigator.clipboard.writeText(r.url); toast("Copied"); } catch { $("#pair-url").select(); } };
  };
  view.querySelectorAll("[data-revoke]").forEach((b) => (b.onclick = async () => {
    const last = dev.passkeys.length === 1;
    if (!confirm(last ? "This is your only Face ID device. After removing it you can't sign in until you run npm run pair on your computer. Remove it?" : "Remove this device's Face ID sign-in?")) return;
    await api("/api/passkeys/revoke", { method: "POST", json: { id: b.dataset.revoke } }); renderMore();
  }));
  $("#logout").onclick = async () => { await api("/api/logout", { method: "POST" }); location.hash = "#/"; renderLogin(); };
  $("#logout-all").onclick = async () => { if (!confirm("Sign out on every device?")) return; await api("/api/logout-all", { method: "POST" }); location.hash = "#/"; renderLogin(); };
}

function importSummaryHtml(s) {
  return `<div class="formula">
    <span>Account</span><span>${esc(s.accountId)}</span>
    ${s.period ? `<span>Period</span><span>${esc(shortDate(s.period.start))} – ${esc(shortDate(s.period.end))}</span>` : ""}
    <span>Already recorded (will be confirmed)</span><span class="amount">${s.matched}</span>
    <span>New — missed by alerts</span><span class="amount">${s.newRows}${s.newDebitPaise ? ` · ${rupees(s.newDebitPaise)}` : ""}</span>
    ${s.review ? `<span>Uncertain → review</span><span class="amount">${s.review}</span>` : ""}
    ${s.alreadyImported ? `<span>Imported before (skipped)</span><span class="amount">${s.alreadyImported}</span>` : ""}
    ${s.notInStatement ? `<span>Alerts not in statement → review</span><span class="amount">${s.notInStatement}</span>` : ""}
    ${s.errors.length ? `<span>Unreadable rows skipped</span><span class="amount">${s.errors.length}</span>` : ""}
  </div>`;
}

const isPdfBytes = (b) => b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46;
let pdfjsLib = null;
async function loadPdfjs() {
  if (!pdfjsLib) {
    pdfjsLib = await import("/vendor/pdf.min.mjs");
    pdfjsLib.GlobalWorkerOptions.workerSrc = "/vendor/pdf.worker.min.mjs";
  }
  return pdfjsLib;
}

/** PDF → statement rows, entirely in the browser. Returns TSV text, or null while waiting for a password. */
async function pdfToTsv(bytes, out) {
  const pass = $("#pdf-pass");
  out.innerHTML = '<p class="muted small">Opening PDF…</p>';
  const r = await extractPages(await loadPdfjs(), bytes.slice(), pass.value);
  if (r.needsPassword) {
    $("#pdf-pass-box").hidden = false;
    $("#pdf-pass-msg").textContent = r.wrongPassword ? "That password didn't open it — try again." : "This PDF is password-protected. Used only here to open it; not saved, not sent.";
    $("#pdf-pass-msg").className = r.wrongPassword ? "small bad-text" : "small muted";
    out.innerHTML = '<p class="small">Enter the PDF password above, then press Preview again.</p>';
    pass.focus();
    return null;
  }
  pass.value = ""; // forget the password as soon as the file is open
  $("#pdf-pass-box").hidden = true;
  const gpay = gpayFromPages(r.pages);
  if (gpay) return { gpay };
  const { rows, headerFound } = pdfToRows(r.pages);
  if (!headerFound) {
    pendingImport = null;
    out.innerHTML = '<p class="bad-text">Couldn\'t find a transaction table in this PDF (looked for Date, Description and Debit/Credit or Amount columns). If it\'s a statement, send a redacted first page so the layout can be supported.</p>';
    return null;
  }
  return { tsv: rowsToTsv(rows) };
}

let pendingImport = null;
async function doImport(input) {
  const out = $("#import-result");
  let body = input.bytes, filename = input.name;
  if (isPdfBytes(input.bytes)) {
    pendingImport = input;
    const res = await pdfToTsv(input.bytes, out);
    if (res === null) return; // waiting for a password: the next Preview retries pendingImport
    if (res.gpay) { pendingImport = null; return importGpay(res.gpay, input, out); }
    body = new TextEncoder().encode(res.tsv);
    filename = `${input.name}.tsv`;
  }
  pendingImport = null;
  out.innerHTML = '<p class="muted small">Reading…</p>';
  const qs = new URLSearchParams({ filename }); if ($("#imp-acct").value) qs.set("account", $("#imp-acct").value);
  const r = await api(`/api/import?${qs}`, { method: "POST", body });
  if (r.status === "error") { out.innerHTML = `<p class="bad-text">${esc(r.error)}</p>`; return; }
  if (r.status === "needs_account") { out.innerHTML = `<p>Couldn't tell which account this is. Pick one above and press Preview again.</p>`; await api(`/api/import/${r.jobId}/cancel`, { method: "POST" }); return; }
  const nothing = r.summary.matched + r.summary.newRows + r.summary.review === 0;
  out.innerHTML = `${importSummaryHtml(r.summary)}<div class="actions">${nothing ? "" : `<button class="primary" id="commit">Import</button>`}<button class="secondary" id="cancel">${nothing ? "Close" : "Cancel"}</button></div>`;
  const finishDoc = async () => { if (input.docId) await api(`/api/documents/${encodeURIComponent(input.docId)}/imported`, { method: "POST" }); };
  $("#cancel").onclick = async () => {
    await api(`/api/import/${r.jobId}/cancel`, { method: "POST" });
    if (nothing) await finishDoc(); // nothing new in it: done with the file
    out.innerHTML = '<p class="small muted">Closed. Nothing was saved.</p>';
  };
  if (!nothing) $("#commit").onclick = async () => {
    $("#commit").disabled = true;
    const k = await commitAll(r.jobId, out, "");
    if (k) { await finishDoc(); out.innerHTML = `<p>✅ Imported: ${k.linked} confirmed · ${k.created} added · ${k.review} to review.</p>`; }
  };
}

/** Applies one import job; large files go in chunks (the server also finishes in the background). Returns counts, or null if stopped. */
async function commitAll(jobId, out, label) {
  for (let i = 0; i < 200; i++) {
    const c = await api(`/api/import/${jobId}/commit`, { method: "POST", allowError: true });
    if (c.ok && c.done) return c.summary.committed;
    if (!c.ok) { out.innerHTML = `<p>${esc(c.error ?? "Import stopped")} — it will finish in the background if it was already started.</p>`; return null; }
    if (c.remaining === null) { // another run (the background job) is applying a chunk right now: wait, then ask again
      out.innerHTML = `<p class="muted small">Importing${esc(label)}…</p>`;
      await new Promise((res) => setTimeout(res, 3000));
      continue;
    }
    out.innerHTML = `<p class="muted small">Importing${esc(label)}… ${c.remaining} row(s) left</p>`;
  }
  return null;
}

/**
 * Google Pay statement: one PDF covering several of your accounts. Each account becomes its own import
 * (matched against what SMS and email already recorded, by UPI id first), previewed together, applied together.
 */
async function importGpay(g, input, out) {
  out.innerHTML = '<p class="muted small">Reading Google Pay statement…</p>';
  const totalsOk = g.stated && g.stated.sentPaise === g.sentPaise && g.stated.receivedPaise === g.receivedPaise;
  const { accounts } = await api("/api/meta");
  const jobs = [], skipped = [];
  for (const grp of g.groups) {
    const account = gpayAccountId(grp, accounts);
    if (!account) { skipped.push(grp); continue; }
    const qs = new URLSearchParams({ filename: `Google Pay · ${grp.label} · ${input.name}`, account });
    const r = await api(`/api/import?${qs}`, { method: "POST", body: new TextEncoder().encode(rowsToTsv([GPAY_TSV_HEADER, ...grp.rows])) });
    if (r.status !== "preview") { if (r.jobId) await api(`/api/import/${r.jobId}/cancel`, { method: "POST" }); skipped.push(grp); continue; }
    jobs.push({ grp, r });
  }
  const check = totalsOk
    ? `<p class="good-text small">✅ Read all ${g.count} payments. Totals match the statement: sent ${rupees(g.sentPaise)}, received ${rupees(g.receivedPaise)}.</p>`
    : `<p class="bad-text small">⚠️ Read ${g.count} payments (sent ${rupees(g.sentPaise)}, received ${rupees(g.receivedPaise)})${g.stated ? `, but the statement says sent ${rupees(g.stated.sentPaise)}, received ${rupees(g.stated.receivedPaise)}` : ""}. Some rows weren't read. Check before importing.</p>`;
  const nothing = jobs.every((j) => j.r.summary.matched + j.r.summary.newRows + j.r.summary.review === 0);
  out.innerHTML = `${check}
    ${jobs.map((j) => `<p><b>${esc(j.grp.label)}</b> · ${j.grp.rows.length} payments</p>${importSummaryHtml(j.r.summary)}`).join("")}
    ${skipped.length ? `<p class="small muted">Not imported (account not tracked in Paisa): ${skipped.map((x) => `${esc(x.label)} (${x.rows.length})`).join(", ")}.</p>` : ""}
    <div class="actions">${nothing ? "" : `<button class="primary" id="commit">Import all</button>`}<button class="secondary" id="cancel">${nothing ? "Close" : "Cancel"}</button></div>`;
  const finishDoc = async () => { if (input.docId) await api(`/api/documents/${encodeURIComponent(input.docId)}/imported`, { method: "POST" }); };
  $("#cancel").onclick = async () => {
    for (const j of jobs) await api(`/api/import/${j.r.jobId}/cancel`, { method: "POST" });
    if (nothing) await finishDoc();
    out.innerHTML = '<p class="small muted">Closed. Nothing was saved.</p>';
  };
  if (!nothing) $("#commit").onclick = async () => {
    $("#commit").disabled = true;
    const total = { linked: 0, created: 0, review: 0 };
    for (const j of jobs) {
      const k = await commitAll(j.r.jobId, out, ` ${j.grp.label}`);
      if (!k) return;
      total.linked += k.linked; total.created += k.created; total.review += k.review;
    }
    await finishDoc();
    out.innerHTML = `<p>✅ Google Pay imported: ${total.linked} confirmed · ${total.created} added · ${total.review} to review.</p>`;
  };
}

// ---------- router ----------
async function renderTxnLink(query) { // a tapped payment notification
  await renderTxns("");
  const id = new URLSearchParams(query).get("id");
  if (id) await openTxn(id);
}
const routes = { "": renderHome, txns: renderTxns, txn: renderTxnLink, budget: renderBudget, review: renderReview, more: renderMore };
const titles = { "": "Paisa Watch", txns: "Spending", txn: "Spending", budget: "Plan", review: "Review", more: "More" };
async function route() {
  closeSheet();
  const [, name = "", query = ""] = /^#\/?([^?]*)\??(.*)$/.exec(location.hash) ?? [];
  if (name === "pair") return renderLogin(pairToken());
  const fn = routes[name] ?? renderHome;
  const tab = name === "txn" ? "txns" : name || "home";
  document.querySelectorAll(".tabbar a").forEach((a) => a.setAttribute("aria-current", (a.dataset.tab === tab) ? "page" : "false"));
  $("#title").textContent = titles[name] ?? "Paisa Watch";
  view.classList.remove("view-txns");
  try {
    document.body.classList.remove("signed-out");
    await fn(query);
    applyWidths(view);
    view.focus({ preventScroll: true });
  } catch (e) {
    if (e instanceof AuthError) return renderLogin();
    view.innerHTML = `<div class="empty">Couldn't load: ${esc(e.message)}.<br><button class="secondary" id="retry">Try again</button></div>`;
    $("#retry").onclick = route;
  }
}
window.addEventListener("hashchange", route);
$("#refresh").onclick = route;
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && !sheet.open) route(); });
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
  // A tapped notification while the app is open: go to the screen it points at.
  navigator.serviceWorker.addEventListener("message", (e) => {
    const u = e.data?.type === "open" && typeof e.data.url === "string" ? e.data.url : null;
    if (u && u.startsWith("#/")) location.hash = u;
  });
}
route();
