# Security and privacy

## What the system never touches
Bank passwords, UPI PINs, card numbers/CVV, OTPs. Access is read-only: Gmail scope `gmail.readonly`; SMS is forwarded only for messages you choose by phrase. OTP-looking SMS are discarded and not stored, even if forwarded.

## Endpoints
| Endpoint | Auth | Notes |
|---|---|---|
| `POST /v1/ingest/gmail` | HMAC-SHA256 over `timestamp.body`, ±5 min | Replays inside the window are harmless (idempotent). |
| `POST /v1/ingest/sms` | Bearer token (≥24 chars, constant-time compare) | iOS Shortcuts cannot compute HMACs, so a long random token + rate limit (30/min) + idempotency. Rotate if the phone is lost. |
| `POST /auth/passkey/*` | Pairing link or session (register); passkey signature (login) | WebAuthn with user verification required (Face ID / passcode). Challenges single-use, 5 min, max 30 open. Requires `X-PW` header. |
| `POST /v1/telegram` | Telegram `secret_token` header | Optional bot. Replies only to your chat id; strangers are ignored. |
| `GET /v1/summary`, `/v1/export`, `POST /v1/import…`, `/v1/replay`, `/v1/transactions/:id/unmerge` | Bearer `API_TOKEN` | Private API (future dashboard). Uploads capped at 2 MB. |
| `GET /v1/health` | none | Returns `{ok:true}` only. |

The Worker refuses requests if a secret is missing or shorter than 24 characters. Secrets live in Cloudflare secrets and Apps Script *Script properties*, never in git (`.dev.vars` is git-ignored).

## Data stored
Last-4 account masks, merchant names, amounts, dates, raw alert text (for parser replay; bodies pruned after `RAW_RETENTION_DAYS`, default 400).

Statements: the decoded file text is stored in `import_jobs.content` only until you import/cancel (or 24 h), then set to NULL. Files sent to the bot also live in your Telegram chat history — delete the message afterwards if you prefer.

## Third parties
| Party | Sees |
|---|---|
| Google | Already has your emails; Apps Script runs in your account. |
| Cloudflare | Ledger data at rest (D1) and in transit. |
| Apple | Shortcuts runs on-device. Push service relays notifications **encrypted end-to-end to your phone** (it sees only the device endpoint, size and timing). Passkeys sync via iCloud Keychain (end-to-end encrypted). |
| Telegram (only if you connect the optional bot) | Alert text: amount, merchant, totals. Not end-to-end encrypted (bot chats never are). |
No AI provider receives data. Any future AI categorisation would send merchant names only, opt-in.

## Rotation
`openssl rand -hex 32` → `wrangler secret put NAME` → update the Shortcut / Script property. Notification keys: `npm run setup -- --rotate-push`, then turn notifications on again on each device. Telegram: `/revoke` in BotFather, then reset the webhook.

## Dashboard
- Sign-in with **Face ID / Touch ID passkeys** → 30-day session (ADR-013). The first passkey needs a one-time setup link printed on your computer by `npm run setup`/`npm run pair` (60 min, single use, only its hash stored); more devices need a signed-in dashboard (More → Add a device, 15 min). Only public keys are stored; a lost phone: More → Face ID devices → ✕, then "Sign out everywhere".
- Optional Telegram sign-in links still work if a bot is connected — then the dashboard is also as safe as your Telegram account (turn on Telegram two-step verification).
- `/api/*` requires the session cookie (`HttpOnly; Secure; SameSite=Strict`); changes also require the `X-PW` header.
- Headers on every page/API response: strict CSP (no inline script/style, `frame-ancestors 'none'`), `nosniff`, `no-referrer`, HSTS, `X-Frame-Options: DENY`.
- Merchant names and bank text are untrusted: the UI escapes every value; a browser test renders `<img onerror=…>` as plain text and checks nothing executes.
- Removing a payment from totals needs explicit confirmation and is reversible (restore / undo merge); all edits are in `audit_log`.
- More → "Sign out everywhere" revokes every session.

## Statement PDFs
- PDF passwords are typed only in the dashboard, used in memory by pdf.js on your device, cleared after opening, and never stored or transmitted (browser test checks every request).
- Waiting PDFs are stored in D1 only until imported/dismissed, then the content is deleted. Listing endpoints never include file content; downloading needs a session.
- The Gmail poller sends statement PDFs signed with the same HMAC as alerts.

## Known gaps
No at-rest encryption beyond Cloudflare's own. The sign-in link appears in your Telegram chat history (single-use and expired after 10 minutes).
