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

## Phase 3 — Budgets and behaviour
Actual-salary cycle start, category limits, Safe-to-Spend with obligations, recurring payment detection (rent/EMI/subscriptions), weekly + cycle reviews with three concrete actions, `/afford`, optional 24-hour pause nudge, SMS expected-frequency staleness, evaluate Pushover for over-limit.
**Acceptance:** `/left` matches a hand calculation from the statement for one full cycle.

## Phase 4 — Dashboard
Mobile-first PWA served by the Worker (passkey or Cloudflare Access auth): glanceable cycle card, transactions with search/filters/corrections, budgets, import/reconciliation, source health.

## Phase 5 — Only if earned
Gmail statement-attachment auto-import, goals, forecasting, optional AI questions over the ledger (merchant names only, opt-in).
