# Notifications

## Delivery
- **iPhone notifications (primary).** Web Push from the Worker to the Paisa Home Screen app (iOS 16.4+), sent through Apple's push service. Payloads are end-to-end encrypted to the phone (RFC 8291); Apple only relays ciphertext. Every subscribed device gets each alert; a device that unsubscribes (HTTP 404/410) is forgotten.
- **Tap → the right screen:** a payment opens that payment (change its category there), "possible duplicate" opens Review, a suggested bill opens Plan, statements and sync problems open More.
- **Quiet vs loud:** quiet alerts are sent as silent notifications with normal urgency; loud ones with sound and `Urgency: high`.
- **Telegram (optional):** if a bot is connected, alerts also go there, with buttons. An alert counts as delivered if any channel accepted it.
- No device and no bot: alerts are kept as `skipped` and visible in the dashboard.


| Event | Level | Example |
|---|---|---|
| Payment, under every threshold | quiet (no sound) | `₹525 · TATA STARBUCKS (Coffee)` / `₹48,200 left · ~₹5,355/day for 9 day(s)` |
| Payment crossing 50/75/90/100 % | loud | `🟠 75% of plan used …` |
| **Every** payment once Safe to Spend is used up (bills still due can't be covered) | loud | `🔴 … Safe to spend is used up: you're ₹1,000 short of covering the bills still due` |
| Category reaches 80% of its cap | loud | `🟠 Food delivery cap …` |
| **Every** payment in a category over its cap | loud | `… ₹150 over its cap` |
| **Every** payment once over the limit | loud | `🔴 ₹20 · ISMAIL M … You're ₹1,235 over your plan, 6 day(s) before salary.` |
| Refund | quiet | `↩️ ₹2,000 refund · …` |
| Income | quiet | `💰 ₹3,00,000 received (Salary)` |
| Transfers, card bill payments, investments | none | — |
| Gmail poller silent > 30 min | loud, once per day | `⚠️ Gmail sync hasn't checked in …` |
| Daily digest 22:00 IST | quiet | today + cycle summary |
| Weekly review, Sunday 21:00 IST | quiet | week vs last week, categories, top merchants, purchases that stood out, one next action |
| Cycle review, when the new salary starts the next cycle | quiet | income, spent, kept %, plan variance, fixed vs everyday, card spend, bills paid/missed, data gaps, **three rupee-ranked actions** |
| New recurring bill noticed (daily scan) | quiet + buttons | `🔁 NETFLIX looks like a monthly bill … [Yes, track it] [No]` |
| No bank SMS for > max(48 h, 4× your usual gap) | loud, once a day | `⚠️ No bank SMS forwarded since … is the Shortcut still on?` |
| Statement PDF arrived by email | quiet | `📄 Statement received by email: … Import it from the dashboard` |
| `/afford` reminder 24 h later | loud | `⏰ Yesterday you were weighing a ₹8,000 purchase…` |

Rules:
- One alert per transaction ever (`dedupe_key = txn:<id>`). A second source for the same payment never re-alerts.
- Backfills (`live=false`), SMS more than 2 days late, and payments dated in a closed cycle are recorded silently.
- Projections are labelled "estimate". Possible duplicates carry a warning line.
- Failed sends are retried by cron (max 5 attempts within 24 h) and visible in `/status`.

iOS reality: "loud" means a normal notification with sound. Web apps can't send Time Sensitive or Critical alerts, so it does **not** bypass Focus or silent mode. Add Paisa to your Focus allow-lists and use Persistent banners — see SETUP step 6.

## Telegram buttons (optional bot)
- Every spend alert has **✏️ Change category**; uncategorised alerts show the picker directly. After choosing, **Always for <merchant>** creates a rule (applied to earlier uncategorised payments from that merchant too). Payment gateways (ICICI, Razorpay, PayU…) never become rules.
- `/review` sends each open item with actions: merge / keep both, keep / remove, confirm own transfer, or the category picker.
- Statement previews carry **Import / Cancel**.
- Only your chat id can press buttons; others are ignored. Every change is in `audit_log`.

## Behavioural design (Phase 3)
- **Feedback timing:** the ping arrives seconds after paying, while the decision is fresh; reviews summarise at natural boundaries (week, salary).
- **Goal salience / mental accounting:** one number — Safe to Spend per day — with bills already set aside, instead of a balance that looks bigger than it is.
- **Loss aversion, used gently:** over-limit messages state the shortfall in rupees, not judgement.
- **Friction before big discretionary buys:** `/afford` shows the effect first and offers a 24-hour reminder for amounts ≥ ₹5,000 (optional, one tap).
- **Implementation intentions:** cycle reviews end with concrete, copy-pasteable actions (`/cap Food delivery 9000`) and point to `/plan` for salary day.
- **Avoiding fatigue:** quiet by default; loud only at thresholds, caps, or past the plan. No streaks or gamification.

## Pushover (evaluated, not adopted)
Its emergency priority can repeat until acknowledged, which Telegram can't. Not built, because it costs a one-time licence, adds a second app, and Telegram's loud messages haven't been tested on your phone yet. Revisit if over-limit pings prove too easy to ignore.
