# Ingestion, deduplication and reconciliation

## Parsers
| Parser | Input | Status |
|---|---|---|
| `idfc_email_v1` | Card purchase, refund, bill-payment-received; savings NEFT credit | Built from the **real** formats in your Gmail (Nov 2026). Declined/login/PIN/marketing mails → ignored. Anything else → `unparsed` (kept, visible in `/status`). |
| `sbi_sms_v1` | UPI debit/credit/reversal, two known wordings | Based on widely reported SBI formats — **confirm with 3–5 of your own SMS**. |
| `idfc_sms_v0` | Savings debit/credit | **Generic guess**, confidence `medium`. Needs your real SMS samples before trusting. IDFC *card* SMS is deliberately ignored (Gmail covers cards; counting both would double count). |

Guards: OTP/CVV/PIN messages are ignored and their body is not stored. Failed/declined UPI is ignored (a reversal is not).

## Five-layer deduplication
1. **Source idempotency** — Gmail message id; SMS = sha256(sender + normalised text); statement row = file + row hash (Phase 2). Replays and retries are no-ops.
2. **Exact reference** — same account + UPI/NEFT/IMPS reference → same transaction, whichever source arrives first.
3. **Cross-source scoring** (`reconcile.ts`) — same account, direction and exact amount; dates within 1 day (alerts/SMS) or 3 days (statements, posting dates); merchant tokens compared (generic words like ICICI/PVT ignored). ≥0.8 → link; 0.6–0.8 → new row flagged `needs_review`; lower → separate.
4. **One-to-one** — a candidate already supported by the *same* source type is never matched (two ₹20 chai alerts stay two). Batch statement matching uses greedy one-to-one assignment.
5. **Human correction** — review queue (`/review` now; merge/unmerge UI in Phase 2/4).

Possible duplicates are **included** in totals until reviewed (budget errs on the side of showing more spend) and flagged in the alert text.

## Backfill
`backfill('2026/10/01')` in Apps Script sends history with `live=false`: stored and deduplicated, never alerted.

## Statement import (Phase 2 — built)
**How:** send the file to the Telegram bot (or `POST /v1/import?filename=&account=` with `API_TOKEN`). You get a preview; nothing touches the ledger until you tap **Import**.

**Formats:** CSV, TSV, semicolon/pipe-delimited, and the HTML-table ".xls" that Indian net banking often produces. Columns are found by header name (Date / Description·Narration·Particulars / Debit·Withdrawal + Credit·Deposit, or Amount with Dr/Cr). Value-date and balance columns are ignored. **Not yet:** PDF (incl. password-protected IDFC card statements), real `.xlsx`, binary Excel 97 — the bot says so and asks for CSV. These need a real sample before building.

**Direction for a single Amount column** is decided once per file: explicit Dr/Cr → sign (minus = debit) → card statement (unmarked = debit) → otherwise the row is rejected rather than guessed.

**Account:** detected from the preamble (bank name + "Account Number"/"Card Number" last 4). If unclear, the bot asks with one button per known account.

**Period:** the "Statement Period: … to …" line when present (never narrower than the rows), else the first/last row dates.

**Reconciliation (per file):**
1. Row identity = sha256(account, date, direction, amount, narration, reference, occurrence #). Two identical rows in one file stay two; the same rows in an overlapping re-upload are skipped ("already imported").
2. Remaining rows are matched to existing transactions of that account (±3 days for posting dates) with **one-to-one assignment** across the whole file. Exact UPI/NEFT references win; merchant mismatch lowers confidence.
3. High confidence → existing row becomes `confirmed`. Medium → new row + `possible_duplicate` review. No match → new `confirmed` row (a payment the live alerts missed; counted, never pinged).
4. Live-only rows inside the statement period with no statement row → `not_in_statement` review (keep / remove).
5. The plan is recomputed at commit, the job is claimed atomically (double taps are harmless), and rows are applied idempotently.
6. Commits run in chunks that fit D1's per-request query limit (see DECISIONS ADR-007): the tap applies the first rows, the minute cron finishes, and the bot messages you when done. Via the API, call `/commit` again while it returns `done:false`.

The decoded file is kept only until commit/cancel or 24 h, then deleted.

## PDF statements (Phase 5)
- **Read on your phone, not the server.** The dashboard opens the PDF with pdf.js in the browser, rebuilds the table from text positions (`web/pdfrows.js`: wrapped headers, dates split over lines, wrapped descriptions, repeated page headers, footers), and uploads only the extracted rows to the same tested importer. Two reasons: Cloudflare's free plan allows ~10 ms CPU per request (too little for PDF parsing), and a **PDF password never leaves your device** — it's typed in the dashboard, used once, cleared, and never sent (verified by recording every network request in a browser test).
- **Arrives by itself:** the Gmail poller forwards statement PDFs it finds (`STATEMENT_QUERY` in `apps-script/Code.gs`); PDFs sent to the bot are kept too. You get a Telegram message; the file waits in More → Import until you import or dismiss it, then the file is deleted. Same file twice is stored once. Max 1.4 MB.
- **Tested on synthetic statements** rendered by Chromium (`scripts/make-pdf-fixtures.mjs`), including a password-protected one (`scripts/encrypt-fixture.py`). Real bank layouts may differ: if a PDF says "couldn't find a transaction table", send a redacted first page.

## Replay
After fixing a parser: `/replay` (or `POST /v1/replay`) re-parses stored `unparsed` messages. Recovered rows are recorded without live alerts.

## Self-transfers
When money leaves one of your savings accounts and the same amount lands in another within a day:
- one leg already known to be a transfer (your name as payee) → both legs paired as `transfer` automatically;
- otherwise (an unknown debit + a non-salary credit) → `possible_self_transfer` review: "Yes, my own transfer" / "No — real spending".
