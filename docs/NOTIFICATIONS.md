# Notifications

| Event | Level | Example |
|---|---|---|
| Payment, under every threshold | quiet (no sound) | `₹525 · TATA STARBUCKS (Coffee)` / `₹48,200 left · ~₹5,355/day for 9 day(s)` |
| Payment crossing 50/75/90/100 % | loud | `🟠 75% of plan used …` |
| **Every** payment once over the limit | loud | `🔴 ₹20 · ISMAIL M … You're ₹1,235 over your plan, 6 day(s) before salary.` |
| Refund | quiet | `↩️ ₹2,000 refund · …` |
| Income | quiet | `💰 ₹3,00,000 received (Salary)` |
| Transfers, card bill payments, investments | none | — |
| Gmail poller silent > 30 min | loud, once per day | `⚠️ Gmail sync hasn't checked in …` |
| Daily digest 22:00 IST | quiet | today + cycle summary |

Rules:
- One alert per transaction ever (`dedupe_key = txn:<id>`). A second source for the same payment never re-alerts.
- Backfills (`live=false`), SMS more than 2 days late, and payments dated in a closed cycle are recorded silently.
- Projections are labelled "estimate". Possible duplicates carry a warning line.
- Failed sends are retried by cron (max 5 attempts within 24 h) and visible in `/status`.

iOS reality: "loud" means a normal Telegram notification with sound. It does **not** bypass Focus or silent mode. To make it effective, allow the Telegram bot chat in your Focus settings and give it a distinct sound — see SETUP step 6.

Phase 3 additions: weekly review, cycle-close review, category thresholds, optional 24-hour pause nudge for large discretionary purchases, affordability check (`/afford 5000`).
