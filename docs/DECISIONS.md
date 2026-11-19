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

## Research notes (Nov 2026)
- Open-source references reviewed: **finos-public** (Python/FastAPI, "all rights reserved", 2 commits), **MoneyTracker/Spendwise** (Next.js/Prisma, no licence; Gmail message-id idempotency, rules → LLM → review), **personal-finance** (local-first SQLCipher; derives PDF passwords from profile — avoided). None licensed for reuse and none parse IDFC; patterns only, no code copied.
- Fold, Axio, INDmoney, Fi: AA-based aggregation dashboards; none enforce a personal hard limit with per-payment over-limit pings. Fold's site could not be fetched from this environment — not assessed in detail.
