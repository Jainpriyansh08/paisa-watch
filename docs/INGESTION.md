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

## Statements (Phase 2)
Planned: upload → detect bank/period → preview → commit through the same `ingest()` with `source='statement'`. Password-protected PDFs decrypted in memory with a password you type per import (never stored).
