# Roadmap

Each phase ends with an end-to-end result you can check on your phone.

## Phase 0 — Context and architecture ✅
Design doc, research, ADRs, data model.

## Phase 1 — Working ingestion ✅ built · ⏳ deploy + device test
- [x] Schema, Db abstraction (D1 / node:sqlite)
- [x] IDFC email parser (real formats), SBI SMS parser, IDFC savings SMS (generic)
- [x] Idempotent ingest, reference + cross-source matching, provenance, audit
- [x] Accounting kinds (card settlement, transfers, refunds, EMI, investments)
- [x] Seed categorisation + review queue
- [x] Telegram alerts (quiet / threshold / over-limit), `/today /month /left /review /status`
- [x] Gmail heartbeat + stale alert; Worker-down email from Apps Script
- [x] 22:00 IST digest, export endpoint, retry of failed alerts
- [ ] **Deploy** (needs your Cloudflare + Telegram + Google) — SETUP.md
- [ ] **Device test** of the Shortcut — IOS_SHORTCUTS.md
- [ ] **Real SMS samples** → confirm SBI + IDFC savings parsers
**Acceptance:** a ₹1 card purchase and a ₹1 UPI payment each produce exactly one ledger row and one Telegram ping; re-sending either produces none.

## Phase 2 — Financial accuracy ✅ built (CSV/XLS) · ⏳ PDF
- [x] Statement import via Telegram document or API: CSV/TSV/HTML-xls, header auto-mapping, account + period detection, malformed-row report
- [x] Preview → Import/Cancel; atomic claim; idempotent rows; 24 h expiry
- [x] One-to-one reconciliation; confirm alert rows; add missed rows silently; `not_in_statement` review
- [x] Review actions: merge / unmerge (API) / keep / remove; category picker; "always" rules with back-fill
- [x] Self-transfer pairing (automatic when certain, review when not)
- [x] Parser replay (`/replay`, `POST /v1/replay`)
- [ ] PDF statements (IDFC card PDF is password-protected) — needs a real sample
- [ ] `.xlsx` — only if your bank can't export CSV
**Acceptance:** uploading an overlapping statement twice changes no totals; every alert-backed row shows `confirmed`. ✔ in tests and on local D1.

## Phase 3 — Budgets and behaviour ✅ built · ⏳ real-data check
- [x] Cycle boundaries from the actual salary credit (early/late), salary auto-recognised
- [x] Bills: `/bill`, `/bills`, daily detection of recurring payments with Yes/No confirmation; paid/due matching (one-to-one)
- [x] Safe to Spend = limit − spent − unpaid bills − buffer; daily allowance; projection (estimate)
- [x] Category caps (`/cap`, `/caps`) with 80% heads-up and loud-over-cap
- [x] Loud on every payment once Safe to Spend is used up
- [x] `/afford` with fits/tight/doesn't-fit and optional 24-hour reminder
- [x] Weekly review (Sun 21:00 IST), cycle review with three rupee-ranked actions, `/plan`
- [x] SMS silence detection relative to your own rhythm
- [x] Pushover evaluated (not adopted, see NOTIFICATIONS)
**Acceptance:** `/left` matches a hand calculation from the statement for one full cycle — needs your real data after deployment.

## Phase 4 — Dashboard ✅ built · ⏳ on your iPhone
- [x] Installable PWA served by the Worker; light/dark; iPhone-sized; no third-party code
- [x] Sign-in by Telegram magic link; 30-day sessions; sign out (everywhere)
- [x] Home: Safe to Spend with the formula, pace estimate, bills paid/due, caps, where it went, income & kept
- [x] Spending: search (merchant/UPI ref), account/category/date/review filters, totals for the filter, cursor paging, detail with provenance + history, category (+ always), payee rename, notes, remove/restore/undo-merge, manual cash entry
- [x] Plan: limit, buffer, caps, bills (add, track suggestions, stop)
- [x] Review queue with one-tap actions; import with preview + chunked commit; status (sources, unreadable messages, failed alerts); JSON export
**Acceptance:** you can understand and correct your finances from the iPhone without editing code or spreadsheets — needs deployment.

## Phase 5 — Selective improvements
- [x] Plain-English questions in Telegram (deterministic, no AI) — `src/ask.ts`
- [x] Guided setup + health check (`npm run setup`, `--check`)
- [x] CI: typecheck + tests on every push
- [x] PDF statements incl. password-protected, read in the browser (tested on synthetic PDFs; real layouts to confirm)
- [x] Statement PDFs picked up from Gmail / Telegram, waiting in the dashboard
- [x] Savings goals with progress, monthly need, `/plan` comparison
- [ ] Forecasting beyond the current projection — only if real cycles show it would change decisions

## Phase 5 — Only if earned (original list)
Gmail statement-attachment auto-import, goals, forecasting, optional AI questions over the ledger (merchant names only, opt-in).
