# Operations

## Testing everything locally
`npm run e2e` (scripts/e2e-local.mjs) runs the whole system on your machine, nothing external:
- the real Worker under `wrangler dev` with a fresh local D1 and all migrations;
- a fake Telegram Bot API (records every message, edit, button; serves files; sends your commands and button taps);
- the real `apps-script/Code.gs` executed in a simulated Apps Script runtime (Gmail search, attachments, UrlFetchApp, Properties, HMAC);
- SMS posted exactly as the iPhone Shortcut sends them;
- Cloudflare cron triggers; and the dashboard in Chromium (Telegram sign-in link, locked-PDF import, search, goals).
It walks a compressed salary cycle — card alerts, duplicates, OTP refusal, rent, salary, over-limit and cap alerts, buttons, questions, CSV and PDF statements, digest/weekly/cycle reviews, `/status`, export — and prints PASS/FAIL (43 checks). It also asserts the PDF password never appears in any network request and that the Worker log has no unhandled errors. Not run in CI (needs a browser); run it before deploying changes.
`TELEGRAM_API_BASE` exists only for this test; leave it unset in production.

## Schedules
| Cron (UTC) | IST | Does |
|---|---|---|
| `* * * * *` | every minute | due reminders; continue a chunked statement import |
| `*/10 * * * *` | every 10 min | :00/:30 retry failed alerts + recover half-processed messages · :10/:40 staleness checks, expire previews, prune old raw text · :20/:50 cycle review when a new cycle starts, daily scan for recurring bills |
| `30 16 * * *` | 22:00 daily | daily summary |
| `30 15 * * SUN` | Sun 21:00 | weekly review |

## Health at a glance
Telegram `/status`: ✅ ok · ⚠️ stale · ❌ error · ⚪ never seen, per source, plus the count of unparsed messages.
- **Gmail** has a heartbeat (poller checks in every 5 min even with no mail). Silent > 30 min → loud Telegram warning (once a day).
- **Worker down** → the Apps Script poller emails you after 3 failed runs (independent channel).
- **SMS** has no heartbeat, so silence is judged against your own rhythm: once there are ≥10 recent bank SMS, no SMS for longer than max(48 h, 4× your median gap) triggers a loud warning (once a day).
- **Telegram failures** are recorded per alert and retried every 10 minutes.

## Self-healing
- **Half-processed messages** (a request died after storing a message but before writing the ledger) are re-applied by the 10-minute maintenance job, so a payment can't get stuck behind the "already seen" check.
- **Interrupted statement imports** stay `committing` and are resumed by the minute cron. A chunk holds a 60 s lease (`lease_until`) so the cron, the dashboard and the Telegram button never run the same job at once. An import whose chunk fails 3 times in a row is stopped as `failed` (error in its summary, file content cleared, rows already applied kept) and you get one Telegram message; send the file again to retry.

## Common fixes
| Symptom | Fix |
|---|---|
| `unparsed` count rising | A bank changed wording. Query `SELECT body FROM raw_events WHERE status='unparsed'`, add a fixture + parser fix, deploy, then `/replay`. |
| Statement preview says "can't find the transaction table" | Header row not recognised — send the first 10 lines (redacted) so the column names can be added. |
| Merged the wrong rows | `POST /v1/transactions/<voided id>/unmerge` (Bearer `API_TOKEN`). |
| Gmail stale | Apps Script → Executions: check errors; re-run `setup()`. |
| No Telegram replies | Re-run `setWebhook`; check `TELEGRAM_CHAT_ID`. |

## Backup and export
- `GET /v1/export` (Bearer `API_TOKEN`) → full JSON ledger.
- `npx wrangler d1 export paisa-watch --remote --output backup.sql` → full SQL dump (do monthly; store privately).
- D1 Time Travel can restore the database to an earlier point (reportedly 7 days on the free plan, 30 on paid) — verify current retention in Cloudflare docs before relying on it.

## Recovery
Ingest is idempotent: re-running the Gmail backfill or re-sending SMS cannot create duplicates. A failed request leaves either nothing or a complete transaction (D1 batch is atomic).
