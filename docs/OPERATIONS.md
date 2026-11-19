# Operations

## Health at a glance
Telegram `/status`: ✅ ok · ⚠️ stale · ❌ error · ⚪ never seen, per source, plus the count of unparsed messages.
- **Gmail** has a heartbeat (poller checks in every 5 min even with no mail). Silent > 30 min → loud Telegram warning (once a day).
- **Worker down** → the Apps Script poller emails you after 3 failed runs (independent channel).
- **SMS** has no heartbeat: silence can mean no payments *or* a broken Shortcut. Check `last event` against your own activity; Phase 3 adds an "expected frequency" check.
- **Telegram failures** are recorded per alert and retried every 10 minutes.

## Common fixes
| Symptom | Fix |
|---|---|
| `unparsed` count rising | A bank changed wording. Query `SELECT body FROM raw_events WHERE status='unparsed'`, add a fixture + parser fix, deploy, then replay (Phase 2 adds a replay command). |
| Gmail stale | Apps Script → Executions: check errors; re-run `setup()`. |
| No Telegram replies | Re-run `setWebhook`; check `TELEGRAM_CHAT_ID`. |

## Backup and export
- `GET /v1/export` (Bearer `API_TOKEN`) → full JSON ledger.
- `npx wrangler d1 export paisa-watch --remote --output backup.sql` → full SQL dump (do monthly; store privately).
- D1 Time Travel can restore the database to an earlier point (reportedly 7 days on the free plan, 30 on paid) — verify current retention in Cloudflare docs before relying on it.

## Recovery
Ingest is idempotent: re-running the Gmail backfill or re-sending SMS cannot create duplicates. A failed request leaves either nothing or a complete transaction (D1 batch is atomic).
