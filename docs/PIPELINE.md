# How payments reach Paisa Watch

Google Pay has no API, and banks don't email every payment, so no single source sees everything.
Each source below covers what the others miss. Every row is deduplicated (UPI id / UTR first, then
amount + date + account), so the same payment arriving from two sources is counted once.

| Source | What it covers | How often | Status |
|---|---|---|---|
| **Bank SMS → iPhone Shortcut** (`/v1/ingest/sms`) | SBI and IDFC savings debits and credits: **Google Pay / UPI**, SIP auto-debits (Groww, IDFC SIPs), rent, EMIs | Seconds | Needs the Shortcut automation set up on the iPhone (`docs/IOS_SHORTCUTS.md`) |
| **Gmail → Apps Script** (`/v1/ingest/gmail`) | IDFC credit cards 1031 / 2913 (incl. RuPay UPI on 2913), IDFC savings credits (salary), SBI credits (UPI, NEFT) | Every 5 min + deep resync 8:30 am / 8:30 pm IST | Live |
| **Gmail → Apps Script**, mutual-fund mails | SIP purchases confirmed by INDmoney, CAMS (ICICI Pru …), KFintech (Quant, Motilal …) → **Investments** (not spending) | Same | Live after `npm run gmail` |
| **Google Pay statement PDF** (dashboard → More → Import) | Every Google Pay payment, any account: the monthly safety net for anything SMS missed | Monthly, by you | Live |
| **Bank / card statement PDFs** | Everything on that account, authoritative | Monthly, by you (or auto-forwarded by Gmail) | Live |

Not covered: SBI **does not email UPI debits**, and Google Pay sends no per-payment email. Between
statements, Google Pay payments are only seen through bank SMS.

## Twice-daily sync (8:45 am / 8:45 pm IST)

1. The Apps Script re-sends every matching email from the last 3 days (8:30). Anything a failed poll missed is picked up; anything already stored is ignored.
2. The Worker (`SYNC_CRON`) re-reads messages that failed to parse, finishes half-processed ones, retries undelivered notifications, then sends a **Sync check** notification:
   what arrived in the last 12 hours per source, and warnings for a silent source (no SMS ever / for 2+ days, Gmail stale), unreadable messages, and failed or impossible notification delivery (no subscribed phone).

## Notifications

The dashboard re-registers this phone's push subscription every time it opens (iOS can expire it silently).
If no phone is subscribed, the sync check says so instead of failing quietly.

## Investments

Investment emails go to the `investments` table, never to `transactions`: the bank debit for the same SIP is
already a ledger row (from SMS or a statement), so counting the email too would double count.
One SIP usually produces two emails (platform + fund house). They merge into one purchase when the scheme matches,
the platforms differ, the dates are at most a day apart, and amounts (if both stated) agree within ₹1.
Two emails from the same platform are always two purchases (daily SIPs). An amount is never invented: Motilal's
email has none, so it stays empty until the INDmoney email for the same SIP fills it in.
