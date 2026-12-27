# Progress

## 2026-12-27 — Sync pipeline overhaul

- Gmail now also reads SBI credit/NEFT alerts and mutual-fund confirmations (INDmoney, CAMS, KFintech) → new Investments card on Home (`migrations/0008_investments.sql`).
- Twice-daily resync: Apps Script deep-resends the last 3 days at 8:30 am/pm IST; the Worker's 10-minute cron (at 8:50 am/pm IST; the free plan allows only 5 crons per account) heals and sends a Sync check notification.
- Google Pay statement PDF import in the dashboard: groups by paying account (SBI, IDFC savings, RuPay card 2913), totals checked against the statement, UPI-id dedupe, no "not in statement" noise.
- Push subscription self-heals on every app open.
- Verified: 214/214 tests; the Google Pay reader on the real Jun–Nov statement reads 666/666 payments, totals equal to the paisa.
- Not yet deployed: needs `npm run setup` (migration + Worker) and `npm run gmail` (Apps Script) on the Mac. iPhone SMS Shortcut still to be set up.

_Last updated: 2026-12-20_

## iPhone notifications + Face ID (replaces the Telegram requirement)
- Alerts arrive as iPhone notifications from the Paisa Home Screen app (Web Push, encrypted end-to-end to the phone); tapping opens the payment, Review, Plan or More.
- Dashboard sign-in with Face ID (passkeys). First phone: one-time link from `npm run setup` / `npm run pair`; more devices: More → Add a device.
- `npm run setup` no longer asks for Telegram (optional with `--telegram`); generates notification keys; prints the Face ID setup link.
- Verified: 198 unit tests (13 new: passkey sign-up/sign-in, replay/forgery/wrong-site rejection, push encryption + VAPID signature), local end-to-end 53/53 including Face ID setup and sign-in in a real browser with a virtual authenticator, encryption cross-checked with the independent `http_ece` library. **Verified on the real iPhone (2026-12-20):** Face ID setup, Home Screen sign-in and the test notification all worked.

## Current state
**All planned phases complete. Tested locally. Not deployed.** GitHub push blocked (Claude's GitHub sign-in refused) — local commits waiting to be pushed. Nothing is connected to your real accounts yet.

### Phase 5 (so far)
- Plain-English questions in Telegram, answered by rules from the ledger (`src/ask.ts`); found and fixed a parsing bug where "over 2000 last month" read as ₹2,000 lakh.
- `npm run setup`: guided deploy (D1, migrations, generated secrets, deploy, Telegram with automatic chat detection, plan settings) and `--check` health verification.
- CI workflow (typecheck + tests).
- Daily allowance rounded down to whole rupees.
- PDF statements (incl. password-protected) parsed in the browser with pdf.js; statement PDFs arriving by Gmail/Telegram wait in the dashboard; savings goals (`/goal`, Plan tab, `/plan`, cycle review).
- Browser test on the real Worker: locked PDF from email → wrong password rejected → right password → 42 rows previewed → committed; re-import shows nothing new; second PDF on the same screen; **no network request contained the password**; no CSP violations. Found and fixed: Preview crashed when importing a second file after a password-protected one.
- Worker bundle with pdf.js: 605 KB gzip (Free limit 3 MB).
- **Full local system test `npm run e2e`: 43/43 checks pass, twice in a row** (real Worker + D1, fake Telegram, real Code.gs in a simulated Apps Script runtime, Shortcut SMS, cron triggers, dashboard in Chromium). Found and fixed: asking "can I afford 8000?" in plain English didn't offer the 24-hour reminder that `/afford` does; test harness hardened against orphaned workerd processes.

### Phase 4 delivered
Mobile dashboard (installable web app) served by the Worker with Telegram magic-link sign-in: Home, Spending (search/filter/fix/add cash), Plan (limit/caps/bills), Review, More (import, status, export, sign-out). See docs/DECISIONS ADR-010.

### Phase 3 delivered
Salary-driven cycles, bills (manual + detected) with paid/due matching, Safe to Spend with daily allowance and projection, category caps, loud-when-used-up alerts, `/afford` + 24-hour reminder, weekly and cycle reviews with three rupee-ranked actions, `/plan`, SMS silence detection. See docs/BUDGET_RULES.md.

### Phase 2 delivered
Statement import (Telegram document or API) with preview → Import/Cancel, one-to-one reconciliation against alerts, missed-alert detection, `not_in_statement` review, merge/unmerge/keep/remove, tap-to-categorise with "always" rules, self-transfer pairing, parser replay.

### Verified
- 175 automated tests pass (`npm test`), incl. PDF fixtures (multi-page card, bank with Debit/Credit/Balance, encrypted), document intake and goals. Earlier: 163, including question parsing/answers and setup helpers (settings SQL round-trips through the app's config loader). `npm run setup -- --check` verified against the real local Worker. Earlier: 127 at Phase 4. Phase 4 adds: full sign-in flow (prefetch-safe, single use, expiry, rate limit), session expiry/revocation, X-PW protection, security headers/CSP, asset ETags, transaction paging/filters/totals, edits with audit, remove/restore, manual entry, dashboard import, review actions, per-endpoint query budget. Browser test (Chromium, iPhone 13/SE, light/dark) on the real Worker + local D1: all screens, no CSP violations or console errors, XSS payload rendered as text, no horizontal scroll. Earlier: Phase 3 adds: no double subtraction of paid bills, early/late salary boundaries, cap alert levels, recurring detection vs habits, reminder delivered once after 24 h, reviews' exact numbers and ranked actions, query budget for every new command and schedule. Earlier:, synthetic data only. Phase 2 covers scenarios 11, 12, 15, 16, 28 end-to-end through the Telegram webhook (mocked Telegram API), plus: every request ≤ 50 D1 queries, a 60-row statement finishing across cron runs exactly once, a crash mid-import resuming without duplicates, half-processed messages recovered.
- `tsc --noEmit` clean.
- Real Worker on local D1 (`wrangler dev`): both migrations apply; SMS → statement preview (1 match, 1 new) → commit (1 confirmed, 1 added) → re-upload (all skipped) → totals correct; 25-row import committed in chunks via the minute cron, total exact (₹325).
- Found and fixed: Cloudflare Free allows only 50 D1 queries per request — statement commits (~7/row) and 50-alert Gmail batches would have failed in production; now chunked/limited and tested. Also: reversal SMS mentioning "failed" were discarded (Phase 1); statement row numbers shifted by blank lines; different-merchant same-amount rows could silently double count (now go to review).

### Not verified (needs you)
- Deploy, Telegram bot, Apps Script, iPhone Shortcut.
- Real SBI / IDFC statement headers (parser maps common column names; send a redacted sample if the preview can't find the table).
- PDF statements (not built), real SMS formats (SBI assumed, IDFC savings guessed).

## Review hardening (high-effort code review, 9 findings, all fixed)
- SMS: real debits with an OTP/"don't share" footer are no longer dropped; "failed" only matches an actual failed transaction.
- Salary guess skips money moved from your own other savings account.
- Imports: 60 s lease stops two runs committing the same job; 3 failures in a row stop a job with one Telegram alert, so it can't block the queue (migration 0006).
- Cycle review sent once per cycle; Gmail poller sent-cache capped to fit Script Properties; bad dashboard cursor returns 400; buffer and goal "0.00" accepted.
- Verified: 185 unit tests, typecheck, local end-to-end 43/43.

## Decisions (Phase 4)
- Telegram magic-link sign-in instead of passwords (ADR-010); dashboard is as safe as your Telegram account.
- No framework/third-party code in the app; data never cached on the device.
- Found in browser testing and fixed: an alert confirmed as "It happened" was re-flagged by the next statement; Plan icon glyph missing on iOS fonts; "1th" ordinals; hidden buttons still visible.

## Decisions (Phase 3)
- Safe to Spend (not just "remaining") drives alerts: once upcoming bills can't be covered, every payment is loud.
- A paid bill moves from "due" to "spent" — never counted twice.
- Detected bills are only suggestions until you tap Yes.
- Advice is rule-based and product-neutral (ADR-009).

## Decisions (Phase 2)
- Statement rows are authoritative: matched rows become `confirmed`; unmatched statement rows are added and counted but never pinged.
- Uncertain matches are counted twice until you review them (budget errs high), never auto-merged.
- No guessing of debit/credit: a single Amount column without Dr/Cr or sign is rejected.
- Gateway merchants (ICICI, Razorpay…) can be categorised per payment but never become rules.

## Next tasks
1. Deploy (docs/SETUP.md), device-test the Shortcut, import one SBI statement.
2. Send masked SMS samples + one redacted statement header (and an IDFC card PDF sample) → parser hardening, PDF support.
3. After deploy: apply migration 0006 (`wrangler d1 migrations apply`), then forecasting only if real use asks for it.
