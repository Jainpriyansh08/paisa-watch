/**
 * Paisa Watch — Gmail poller (Google Apps Script, runs inside your own Google account).
 *
 * Reads ONLY payment alert emails (IDFC FIRST, SBI credit/NEFT alerts) and mutual-fund purchase
 * confirmations (INDmoney, CAMS, KFintech), and forwards their text to the Worker, signed with HMAC.
 * It never modifies, labels or deletes mail. All parsing happens in the Worker (tested code).
 *
 * Script properties (Project Settings → Script properties):
 *   WORKER_URL          e.g. https://paisa-watch.<you>.workers.dev
 *   GMAIL_HMAC_SECRET   same value as the Worker secret
 *   ALERT_EMAIL         optional; where to send "Worker unreachable" emails (defaults to you)
 *
 * Setup: run `setup()` once from the editor and approve the permissions.
 */

var QUERY = 'from:(noreply@idfcfirstbank.com OR transaction.alerts@idfcfirstbank.com'
  + ' OR cbsalerts.sbi@alerts.sbi.bank.in OR neftinfo.itps@alerts.sbi.bank.in'
  + ' OR transactions@transactions.indmoney.com OR camsonline.com OR kfintech.com)';
var MAX_PER_REQUEST = 2; // each alert can cost ~20 database queries; the Worker accepts 2 per request

function props_() { return PropertiesService.getScriptProperties(); }

/** Installs the 5-minute poll and the twice-daily resync (idempotent). */
function setup() {
  // `npm run gmail` uploads a Local.gs with LOCAL_CONFIG (Worker URL + secret); move it into Script properties.
  if (typeof LOCAL_CONFIG !== 'undefined' && LOCAL_CONFIG.WORKER_URL) props_().setProperties(LOCAL_CONFIG);
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'poll' || t.getHandlerFunction() === 'resync') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('poll').timeBased().everyMinutes(5).create();
  // 8:30 am and 8:30 pm IST (appsscript.json timeZone), just before the Worker's 8:45 sync report.
  ScriptApp.newTrigger('resync').timeBased().atHour(8).nearMinute(30).everyDays(1).create();
  ScriptApp.newTrigger('resync').timeBased().atHour(20).nearMinute(30).everyDays(1).create();
  poll();
}

/**
 * Deep resync: re-sends every matching email from the last 3 days, ignoring the local "already sent" cache.
 * Catches anything a failed or skipped poll missed. The Worker drops what it already has, so this is safe.
 */
function resync() {
  var msgs = collect_(QUERY + ' newer_than:3d', 0, 100);
  var failed = 0;
  for (var i = 0; i < msgs.length; i += MAX_PER_REQUEST) {
    var res = send_({ live: true, messages: msgs.slice(i, i + MAX_PER_REQUEST) });
    if (!res.ok) failed++;
  }
  Logger.log('resync: ' + msgs.length + ' emails checked, ' + failed + ' failed request(s)');
  trackHealth_(failed === 0);
}

/** Live polling: last 2 days of alerts; the Worker ignores anything it has already seen. */
function poll() {
  var seen = loadSeen_();
  var messages = collect_(QUERY + ' newer_than:2d', 0, 100).filter(function (m) { return !seen[m.id]; });
  var ok = true;
  for (var i = 0; i < messages.length || i === 0; i += MAX_PER_REQUEST) {
    var batch = messages.slice(i, i + MAX_PER_REQUEST);
    // Send even an empty batch: it is the heartbeat that proves the poller is alive.
    var res = send_({ live: true, messages: batch });
    if (res.ok) batch.forEach(function (m) { seen[m.id] = Date.now(); });
    else ok = false;
  }
  saveSeen_(seen);
  try { pollStatements(); } catch (e) { console.warn('statement scan failed: ' + e); } // never blocks payment alerts
  trackHealth_(ok);
}

/**
 * One click from the editor: loads the last 30 days (cards, SBI credits, SIP confirmations) without alerts.
 * Keeps going for up to ~4.5 minutes; if it logs "run again", run it again until it logs "done".
 */
function backfillLast30Days() {
  var d = new Date(Date.now() - 30 * 86400000);
  var after = Utilities.formatDate(d, 'Asia/Kolkata', 'yyyy/MM/dd');
  var started = Date.now();
  while (Date.now() - started < 270000) {
    if (backfill(after) === 'done') { Logger.log('done: last 30 days loaded'); return; }
  }
  Logger.log('run again to continue');
}

/**
 * Historical backfill — never triggers live alerts.
 * Example: backfill('2026/10/01') then run again until it logs "done".
 */
function backfill(afterDate) {
  var PAGE = 20; // threads per run; messages are then sent MAX_PER_REQUEST at a time
  var start = Number(props_().getProperty('BACKFILL_OFFSET') || '0');
  var msgs = collect_(QUERY + ' after:' + afterDate, start, PAGE);
  if (!msgs.length) { props_().deleteProperty('BACKFILL_OFFSET'); Logger.log('done'); return 'done'; }
  for (var i = 0; i < msgs.length; i += MAX_PER_REQUEST) {
    var res = send_({ live: false, messages: msgs.slice(i, i + MAX_PER_REQUEST) });
    if (!res.ok) throw new Error('Backfill failed at offset ' + start + ': ' + res.code + ' ' + res.text + ' — run again to resume');
  }
  props_().setProperty('BACKFILL_OFFSET', String(start + PAGE));
  Logger.log('sent ' + msgs.length + ' messages from thread offset ' + start + ' — run again to continue');
}

/**
 * Monthly statement PDFs (often password-protected) are forwarded as-is. The Worker keeps them until you
 * import them in the dashboard, where the PDF is opened on your phone — its password never reaches the server.
 * Adjust STATEMENT_QUERY if your bank's statement emails come from another address.
 */
var STATEMENT_QUERY = 'has:attachment filename:pdf newer_than:7d (from:idfcfirstbank.com OR from:sbi.co.in) (statement OR e-statement OR "account summary")';

function pollStatements() {
  var p = props_();
  var done = JSON.parse(p.getProperty('STATEMENTS_SENT') || '{}');
  var cutoff = Date.now() - 30 * 86400000;
  Object.keys(done).forEach(function (k) { if (done[k] < cutoff) delete done[k]; });
  GmailApp.search(STATEMENT_QUERY, 0, 10).forEach(function (th) {
    th.getMessages().forEach(function (m) {
      m.getAttachments({ includeInlineImages: false }).forEach(function (a, i) {
        var key = m.getId() + ':' + i;
        if (done[key] || a.getContentType() !== 'application/pdf' || a.getSize() > 1400000) return;
        var res = send_({ fileName: a.getName(), subject: m.getSubject(), from: m.getFrom(), receivedAt: m.getDate().toISOString(),
          contentB64: Utilities.base64Encode(a.getBytes()) }, '/v1/ingest/document');
        if (res.ok || res.code === 422) done[key] = Date.now(); // 422 = not a usable PDF; don't retry forever
      });
    });
  });
  p.setProperty('STATEMENTS_SENT', JSON.stringify(done));
}

function collect_(query, start, max) {
  var out = [];
  var threads = GmailApp.search(query, start, max);
  threads.forEach(function (th) {
    th.getMessages().forEach(function (m) {   // every message: Gmail groups same-day alerts into one thread
      out.push({
        id: m.getId(),
        from: m.getFrom(),
        subject: m.getSubject(),
        body: m.getPlainBody().slice(0, 4000),
        receivedAt: m.getDate().toISOString()
      });
    });
  });
  return out;
}

function send_(payload, path) {
  var p = props_();
  var url = p.getProperty('WORKER_URL'), secret = p.getProperty('GMAIL_HMAC_SECRET');
  if (!url || !secret) throw new Error('Set WORKER_URL and GMAIL_HMAC_SECRET in Script properties');
  var body = JSON.stringify(payload);
  var ts = String(Math.floor(Date.now() / 1000));
  var sig = Utilities.computeHmacSha256Signature(ts + '.' + body, secret, Utilities.Charset.UTF_8).map(function (b) {
    return ('0' + (b & 0xff).toString(16)).slice(-2);
  }).join('');
  try {
    var r = UrlFetchApp.fetch(url.replace(/\/$/, '') + (path || '/v1/ingest/gmail'), {
      method: 'post', contentType: 'application/json', payload: body, muteHttpExceptions: true,
      headers: { 'x-pw-timestamp': ts, 'x-pw-signature': sig }
    });
    var code = r.getResponseCode();
    return { ok: code === 200, code: code, text: r.getContentText().slice(0, 300) };
  } catch (e) {
    return { ok: false, code: 0, text: String(e) };
  }
}

/** Remember sent message ids for 3 days to save quota (the Worker is idempotent regardless). */
function loadSeen_() {
  var raw = props_().getProperty('SEEN') || '{}';
  var seen = JSON.parse(raw), cutoff = Date.now() - 3 * 86400000;
  Object.keys(seen).forEach(function (k) { if (seen[k] < cutoff) delete seen[k]; });
  return seen;
}
/**
 * A Script Property value is limited to ~9 KB, so keep only the newest SEEN_MAX ids (~33 bytes each).
 * Never throws: losing the cache only means a few alerts are re-sent, which the Worker ignores.
 */
var SEEN_MAX = 200;
function saveSeen_(seen) {
  try {
    var keep = {};
    Object.keys(seen)
      .sort(function (a, b) { return seen[b] - seen[a]; })
      .slice(0, SEEN_MAX)
      .forEach(function (k) { keep[k] = seen[k]; });
    props_().setProperty('SEEN', JSON.stringify(keep));
  } catch (e) {
    console.warn('could not save sent-message cache: ' + e);
  }
}

/** Independent failure channel: if the Worker is unreachable for 3 polls in a row, email yourself once. */
function trackHealth_(ok) {
  var p = props_();
  if (ok) { p.setProperty('FAILS', '0'); p.deleteProperty('EMAILED'); return; }
  var fails = Number(p.getProperty('FAILS') || '0') + 1;
  p.setProperty('FAILS', String(fails));
  if (fails >= 3 && !p.getProperty('EMAILED')) {
    MailApp.sendEmail(p.getProperty('ALERT_EMAIL') || Session.getActiveUser().getEmail(),
      'Paisa Watch: Worker unreachable',
      'The Gmail poller could not deliver alerts for ' + fails + ' runs. Card spending is not being recorded. ' +
      'Check the Worker deployment and the GMAIL_HMAC_SECRET. Mail is safe in Gmail and will be re-sent when it recovers (last 2 days).');
    p.setProperty('EMAILED', '1');
  }
}
