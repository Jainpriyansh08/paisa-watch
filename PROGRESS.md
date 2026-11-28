# Progress

_Last updated: 2026-11-20_

## Current state
**Phases 1, 2 and 3 code complete and tested locally. Not deployed.** Nothing is connected to your real accounts yet.

### Phase 3 delivered
Salary-driven cycles, bills (manual + detected) with paid/due matching, Safe to Spend with daily allowance and projection, category caps, loud-when-used-up alerts, `/afford` + 24-hour reminder, weekly and cycle reviews with three rupee-ranked actions, `/plan`, SMS silence detection. See docs/BUDGET_RULES.md.

### Phase 2 delivered
Statement import (Telegram document or API) with preview → Import/Cancel, one-to-one reconciliation against alerts, missed-alert detection, `not_in_statement` review, merge/unmerge/keep/remove, tap-to-categorise with "always" rules, self-transfer pairing, parser replay.

### Verified
- 107 automated tests pass (`npm test`). Phase 3 adds: no double subtraction of paid bills, early/late salary boundaries, cap alert levels, recurring detection vs habits, reminder delivered once after 24 h, reviews' exact numbers and ranked actions, query budget for every new command and schedule. Earlier:, synthetic data only. Phase 2 covers scenarios 11, 12, 15, 16, 28 end-to-end through the Telegram webhook (mocked Telegram API), plus: every request ≤ 50 D1 queries, a 60-row statement finishing across cron runs exactly once, a crash mid-import resuming without duplicates, half-processed messages recovered.
- `tsc --noEmit` clean.
- Real Worker on local D1 (`wrangler dev`): both migrations apply; SMS → statement preview (1 match, 1 new) → commit (1 confirmed, 1 added) → re-upload (all skipped) → totals correct; 25-row import committed in chunks via the minute cron, total exact (₹325).
- Found and fixed: Cloudflare Free allows only 50 D1 queries per request — statement commits (~7/row) and 50-alert Gmail batches would have failed in production; now chunked/limited and tested. Also: reversal SMS mentioning "failed" were discarded (Phase 1); statement row numbers shifted by blank lines; different-merchant same-amount rows could silently double count (now go to review).

### Not verified (needs you)
- Deploy, Telegram bot, Apps Script, iPhone Shortcut.
- Real SBI / IDFC statement headers (parser maps common column names; send a redacted sample if the preview can't find the table).
- PDF statements (not built), real SMS formats (SBI assumed, IDFC savings guessed).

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
3. Phase 4: mobile dashboard (PWA) with secure login — glanceable Safe to Spend, searchable transactions, corrections, budgets, imports, source health.
