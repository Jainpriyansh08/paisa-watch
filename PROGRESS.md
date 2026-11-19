# Progress

_Last updated: 2026-11-20_

## Current state
**Phase 1 code complete, tested locally. Not deployed.** Nothing is connected to your real accounts yet.

### Verified
- 59 automated tests pass (`npm test`) covering scenarios 1–14, 17–27 and 30 from the brief, with synthetic data.
- `tsc --noEmit` clean; `wrangler deploy --dry-run` bundles (48 KB).
- Ran the real Worker locally (`wrangler dev` + local D1): SMS created → resend = duplicate → reworded SMS linked by reference → bad token 401 → signed Gmail batch ingested → `/v1/summary` totals correct.
- IDFC email parser written against the actual alert formats in your Gmail (Nov 2026).

### Not verified (needs you)
- Cloudflare deploy, Telegram bot, Apps Script poller in your Google account.
- iOS Shortcut behaviour on your iPhone/iOS version.
- SBI SMS wording vs. your real messages; IDFC savings SMS format (parser is a generic guess).
- Real notification behaviour under your Focus settings.

## Decisions
See docs/DECISIONS.md. Key: Worker + D1 core, Apps Script only as the Gmail adapter, Telegram first, integer paise, no Account Aggregator, rules before AI.

## Open issues
1. Repository: code lives in a new local repo and must be pushed to a **new private GitHub repo** (not the public portfolio).
2. Real SMS samples needed (masked).
3. Statement import, corrections UI, dashboard: Phases 2–4.
4. Possible duplicates count toward spend until reviewed (deliberate; revisit after real data).

## Next tasks
1. Deploy (SETUP.md) and device-test (IOS_SHORTCUTS.md).
2. Add real masked SMS fixtures; adjust parsers.
3. Phase 2: statement import + reconciliation + Telegram category buttons.
