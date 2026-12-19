# Architecture decisions

## ADR-001 — Core: Cloudflare Worker + D1; Gmail via Apps Script adapter
**Status:** accepted (Nov 2026). Replaces the earlier draft "Google Sheets + Apps Script as the whole system".

| Criterion | A. Sheets + Apps Script only | B. **Worker + D1, Apps Script as Gmail adapter** | C. Supabase/Postgres + worker |
|---|---|---|---|
| Financial correctness | Weak: no transactions or unique constraints; concurrent triggers can double-write | Strong: SQL, `UNIQUE` constraints, atomic batches | Strong |
| Webhook security | Weak: `doPost` cannot read request headers, so no header auth/HMAC, and endpoint must be "Anyone" | Strong: headers, HMAC, constant-time checks, rate limits | Strong |
| Gmail access | Native, no OAuth app | Native via Apps Script (no OAuth app to maintain) | Needs an OAuth client; refresh tokens of apps in *Testing* expire after 7 days |
| Cost | ₹0 | ₹0 (free tier: 100k D1 row writes/day, 5M reads/day; queries fail past the limit since 1 Sep 2026) | Free tier pauses idle projects |
| Maintenance | Low, but scripts are hard to test | Low; one TypeScript codebase, fully tested locally | Medium |
| Privacy | Google only | Google + Cloudflare | Google + Supabase |

**Decision:** B. The deciding factors were Apps Script's inability to authenticate webhooks properly and the need for database-enforced idempotency. Apps Script stays only where it is strongest: reading your Gmail without an OAuth app. Expected volume (~10–30 events/day) is far below free-tier limits.

## ADR-002 — Notifications: Telegram first
Telegram Bot API: free, instant, two-way (commands, later inline buttons), `disable_notification` gives "quiet vs loud" per message. Limits: a non-silent Telegram message is **not** an iOS Critical Alert; it respects Focus/silent mode, and per-chat sounds are controlled in iOS/Telegram settings, not by the bot. Pushover (one-time licence) advertises an emergency priority that can repeat until acknowledged; evaluate in Phase 3 only if Telegram over-limit pings prove too easy to ignore — not verified yet.

## ADR-003 — SMS capture: iOS Shortcuts "Message" automation
Apple's Shortcuts supports a Message trigger filtered by sender or phrase, which can run immediately (iOS then always shows a "running automation" notification). There is no API for historical SMS on iOS, so gaps (phone offline, automation disabled) are recovered from monthly statements. Must be verified on your device — see IOS_SHORTCUTS.md.

## ADR-004 — No Account Aggregator (for now)
RBI's AA network only serves regulated Financial Information Users certified through Sahamati; an individual cannot onboard for personal use. Sandboxes exist (e.g. Finvu) but don't reach real accounts. Revisit only via a licensed consumer app that exports data.

## ADR-005 — Rules before AI
Categorisation is deterministic rules + your corrections. An LLM may later suggest categories for *merchant names only*, never amounts/dates, and only with explicit opt-in.

## ADR-006 — Money in integer paise; dates in IST
No floats anywhere. Transaction time is stored only when the source states it (IDFC card emails don't).

## ADR-007 — Stay inside D1's per-request query limit
**Fact (Cloudflare docs, verified Nov 2026):** 50 D1 queries per Worker invocation on Free, 1,000 on Workers Paid.
**Measured:** SMS ingest + alert ≈ 19 queries; a Gmail alert ≈ 20; a statement row ≈ 7 (12 worst case).
**Decision:** every request is designed and tested to stay ≤ 45 (`test/budget.test.ts`):
- Gmail poller sends ≤ 2 alerts per request (Worker rejects more with 413).
- Statement commits run in **chunks**: the Import tap applies what fits, a once-a-minute cron continues, and you get a message when it finishes. Each chunk re-plans from the database, so a crash resumes without duplicates. Free plan ≈ 3–4 rows/minute (a 60-row statement ≈ 18 min); on Workers Paid ($5/month) set `D1_QUERY_BUDGET=900` and typical statements finish in one tap.
- Maintenance work (retries, orphan recovery, replay) is capped per run.
Batches are counted per statement (conservative; whether D1 counts a batch as one query isn't documented).

## ADR-008 — Scheduling within Free-plan limits
Cloudflare Free allows 5 cron triggers per account (limits page). This uses 4: every minute (reminders, chunked imports), every 10 minutes (maintenance rotated across three slots so each run stays under the query budget), 22:00 IST digest, Sunday 21:00 IST weekly review. The cycle review and the daily bill-detection scan run inside the rotated maintenance slot instead of taking extra triggers.

## ADR-009 — Advice stays rule-based and product-neutral
Reviews and `/plan` only re-present ledger numbers and rank fixed rules by rupee impact. They never recommend specific investment products. Investing guidance is limited to an order of priorities: clear revolving card balances and high-interest loans, then build an emergency fund, then invest, with a SEBI-registered adviser for product choices.

## ADR-010 — Dashboard: PWA served by the Worker, Telegram magic-link sign-in (superseded by ADR-013 for sign-in)
- **App:** plain HTML/CSS/JS (no framework, no third-party code) packed into the Worker at build time (`scripts/build-web.mjs`), so one deploy ships everything and every response carries the same security headers. Installable to the iPhone home screen; the service worker caches only the shell — financial data is never cached.
- **Sign-in:** a one-time link sent to the owner's Telegram chat (10-minute expiry, single use, 3 per 10 minutes). Opening it shows a "Sign in" button (POST), so link previews and scanners that open URLs can't burn or use it. Sessions last 30 days; only SHA-256 hashes of tokens and session ids are stored; "sign out everywhere" revokes all.
- **Why not passwords/passkeys:** no secret to store or forget, and the owner already proves identity through Telegram for every alert. Trade-off: dashboard access is as strong as the Telegram account (enable Telegram two-step verification). Cloudflare Access can be added in front as a second lock without code changes.
- **Request protection:** cookie `HttpOnly; Secure; SameSite=Strict`; every state change also requires an `X-PW: 1` header (cross-site forms can't set it); CSP `default-src 'self'` with no inline scripts or styles (bar widths are set through the DOM).

## ADR-011 — PDFs are parsed in the browser
Cloudflare Workers Free allows ~10 ms CPU per request; parsing a PDF takes far longer. Parsing in the dashboard (pdf.js, Mozilla, Apache-2.0 — the app's only third-party code, loaded only for imports) also means a statement password never reaches the server. The browser sends extracted rows as TSV to the existing `/api/import`, so all reconciliation stays server-side and tested. Emailed statements are held in `pending_documents` (D1 row limit ⇒ 1.4 MB cap) until imported, then deleted.

## ADR-012 — Goals count only what they're told to
A goal's progress = what you enter as already saved + investments/transfers to a payee you choose (e.g. ZERODHA) since the goal was created. Without a payee nothing is attributed, because guessing which money is "for" a goal would make the number untrustworthy. The required monthly amount is shown next to pay-yourself-first in `/plan`.

## Research notes (Nov 2026)
- Open-source references reviewed: **finos-public** (Python/FastAPI, "all rights reserved", 2 commits), **MoneyTracker/Spendwise** (Next.js/Prisma, no licence; Gmail message-id idempotency, rules → LLM → review), **personal-finance** (local-first SQLCipher; derives PDF passwords from profile — avoided). None licensed for reuse and none parse IDFC; patterns only, no code copied.
- Fold, Axio, INDmoney, Fi: AA-based aggregation dashboards; none enforce a personal hard limit with per-payment over-limit pings. Fold's site could not be fetched from this environment — not assessed in detail.

## ADR-013 — iPhone notifications and Face ID replace Telegram as the default
- **Why:** the owner found a separate chat app redundant. The dashboard is already a Home Screen web app, and iOS 16.4+ gives such apps real notifications (Web Push) and Face ID sign-in (passkeys) — so nothing outside Cloudflare + the iPhone is needed.
- **Notifications:** standard Web Push (RFC 8030/8291/8292) implemented with WebCrypto only — no libraries. Payloads are encrypted to the device; Apple relays ciphertext. VAPID keys are generated by `npm run setup` and kept as Worker secrets. Verified by tests that decrypt as the phone would, plus an independent decryption with the `http_ece` library.
- **Sign-in:** WebAuthn passkeys, user verification required, attestation "none" (trust comes from the pairing link, not the authenticator vendor). The first passkey is bound to a one-time link created on the owner's computer, so a stranger who finds the URL can't enrol. ES256 and RS256 accepted; signature counters checked when non-zero (iCloud passkeys report 0).
- **Telegram kept, optional:** existing bot code stays and works if configured (alerts go to both). Its conversational extras (plain-English questions, `/afford` reminders) are Telegram-only for now.
- **Trade-offs:** web notifications can't be Time Sensitive/Critical, so they don't break through Focus unless Paisa is allowed there. Push needs the Home Screen app (not Safari tabs).
