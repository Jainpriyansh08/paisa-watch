# Data model and accounting rules

Source: `migrations/0001_init.sql`. Money = `INTEGER` paise. Dates = `YYYY-MM-DD` IST. Timestamps = ISO UTC.

| Table | Purpose |
|---|---|
| `accounts` | Auto-created per bank + last 4 (`idfc_cc_1234`, `sbi_sb_5678`, `idfc_sb_9012`). Never stores full numbers. |
| `raw_events` | Every input exactly as received; `UNIQUE(source, source_event_id)` is layer-1 idempotency. Keeps unparsed inputs for replay after parser fixes. `live=0` for backfills. OTP bodies are never stored. |
| `transactions` | Canonical money movements. `UNIQUE(account_id, reference)` when a reference exists. |
| `transaction_sources` | Provenance: which raw events support which transaction and how they matched. |
| `category_rules` | Your rules (beat seed rules). |
| `review_items` | Possible duplicates, uncategorised, low-confidence parses. |
| `notification_events` | One row per alert (`UNIQUE dedupe_key`), with attempts/errors. |
| `source_heartbeats` | Last contact / last event / last error per source. |
| `settings` | JSON config overrides (salary day, limit, own names, employer, rent payee…). |
| `audit_log` | Creates, links, corrections. |

## Accounting kinds
| Kind | Example | Counts as spend? |
|---|---|---|
| `expense` | Card purchase, UPI to a shop, rent | Yes, when it happens |
| `debt_payment` | Loan EMI | Yes (cash outflow budget) |
| `refund` / `reversal` | Card refund, UPI reversal | Reduces spend |
| `card_settlement` | Paying the card bill (either side) | **No** — the purchases already counted |
| `transfer` | SBI ⇄ IDFC between your own accounts | No |
| `investment` | Zerodha, mutual funds | No (shown separately as invested) |
| `income` | Salary, other credits | No |

Classification: `src/classify.ts`. Self-transfers are detected from your name as banks print it (`settings.ownNames`); card payments and investments from configurable patterns.

| `obligations` | Tracked bills: name/pattern, expected amount ±%, due day, kind, counts-in-plan, status proposed/active/dismissed. |
| `category_budgets` | Per-cycle caps per category (strict = loud on every payment over). |
| `reminders` | One-off reminders (e.g. the 24-hour pause from `/afford`). |
| `import_jobs` | Statement uploads: preview → committing (chunked) → committed, or `failed` after 3 failed chunks in a row (`failures`). `lease_until` marks a chunk in progress. |
| `pending_documents` | Statement PDFs from Gmail/Telegram waiting to be imported in the dashboard; content deleted once imported or dismissed. |
| `goals` | Savings goals: target, date, already-saved amount, optional payee whose investments/transfers count toward it. |

## Not yet modelled (by design)
Card outstanding balance, EMI principal/interest split, account balances, savings goals.
