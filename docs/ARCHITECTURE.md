# Architecture

## Components
| Component | Where it runs | Responsibility |
|---|---|---|
| Gmail poller (`apps-script/Code.gs`) | Your Google account (Apps Script) | Every 5 min, read IDFC alert emails (read-only scope), forward text to the Worker with an HMAC signature, 2 per request. Sends an empty batch as a heartbeat. Emails you if the Worker is unreachable for 3 runs. |
| SMS forwarder | iPhone Shortcuts personal automation | On a bank SMS containing "debited"/"credited", POST the text + sender to the Worker with a bearer token. |
| Worker (`src/worker.ts`, `src/app.ts`) | Cloudflare Workers | Authenticates input, parses, deduplicates, classifies, categorises, stores, notifies. Serves Telegram webhook and a private JSON API. |
| Ledger | Cloudflare D1 (SQLite) | Raw events, canonical transactions, provenance, rules, notifications, heartbeats, audit log. |
| Cron (Worker) | Every minute · every 10 min · 22:00 IST | Continue chunked statement imports · retry failed alerts, recover half-processed messages, flag a silent Gmail poller, expire previews, prune old raw bodies · daily digest. |
| iPhone notifications | Web Push via Apple | Alerts, digests, reviews; tap opens the matching dashboard screen. `src/webpush.ts`. |
| Face ID sign-in | Passkeys (WebAuthn) | Dashboard sign-in; first device paired with a one-time link. `src/passkey.ts`, `src/cbor.ts`. |
| Telegram bot (optional) | Telegram | Alerts, commands, buttons, statement uploads. |
| Dashboard (`web/`, `src/web.ts`) | Same Worker | Installable mobile web app: Home (Safe to Spend), Spending (search/filter/fix/add), Plan (limit, caps, bills), Review, More (import, status, export, sign-out). Session-authenticated `/api/*`. |

## Request flow (live payment)
```
SMS arrives ─► Shortcut POST /v1/ingest/sms (Bearer)
  ─► rate limit (30/min) ─► sha256(sender|text) = source_event_id
  ─► INSERT raw_events … ON CONFLICT DO NOTHING            (layer 1 idempotency)
  ─► parse (OTP → redacted & ignored; failed txn → ignored; unknown format → 'unparsed', kept)
  ─► account auto-created by bank + last-4
  ─► classify accounting kind  ─► categorise
  ─► same (account, reference)? → link                     (layer 2a exact)
  ─► fuzzy candidate from another source? high → link; medium → new row + review item (layer 2b/3)
  ─► else INSERT transaction + provenance + audit (one D1 batch, atomic)
  ─► live & within 2 days & current cycle? → alert once (dedupe key txn:<id>)
```

## Code map
`src/statements/*` statement table reader + column mapping · `importer.ts` preview/chunked commit · `review.ts` corrections, merge/unmerge, replay, orphan recovery · `transfers.ts` self-transfer pairing · `bot.ts` Telegram commands/buttons/documents · `src/parsers/*` pure parsers · `classify.ts` accounting kind · `categorise.ts` rules · `reconcile.ts` match scoring + one-to-one · `ingest.ts` orchestration · `cycle.ts`/`budget.ts` salary-cycle maths · `notify.ts`/`telegram.ts` alerts · `health.ts` freshness · `auth.ts` bearer/HMAC · `app.ts` routes + cron · `worker.ts` Cloudflare entry.

All domain logic is pure or depends only on the small `Db` interface, so the same code runs on D1 in production and on `node:sqlite` in tests.
