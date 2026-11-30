# Setup

## Fast path (≈10 minutes)
```bash
npm install
npm run setup            # Cloudflare login, database, secrets, deploy, Telegram bot, your plan
npm run setup -- --check # verify everything is wired up
```
It deploys first and then sets secrets, detects your Telegram chat automatically (you send the bot one message), and prints the iPhone Shortcut token and the Apps Script secret **once** — save them in your password manager. Re-running is safe: existing secrets are kept (`--rotate` regenerates them, `--telegram` reconnects the bot). Then do the two steps it can't do for you: **§4 Apps Script** and **docs/IOS_SHORTCUTS.md**.

The manual steps below do the same thing by hand.

# Manual setup (≈30 minutes)

You need: a free Cloudflare account, Telegram, your Google account, your iPhone. Generate every secret with `openssl rand -hex 32` (or any password manager, ≥32 random characters). Never paste secrets into chats.

## 1. Deploy the Worker
```bash
npm install
npx wrangler login
npx wrangler d1 create paisa-watch          # copy database_id into wrangler.toml
npm run db:migrate:remote
npx wrangler secret put SMS_INGEST_TOKEN
npx wrangler secret put GMAIL_HMAC_SECRET
npx wrangler secret put API_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npm run deploy                               # prints https://paisa-watch.<you>.workers.dev
# Optional: on Workers Paid ($5/mo) statements import in one tap instead of a few rows/minute:
#   set D1_QUERY_BUDGET = "900" under [vars] in wrangler.toml and deploy again
curl https://paisa-watch.<you>.workers.dev/v1/health   # {"ok":true}
```

## 2. Telegram bot
1. In Telegram, message **@BotFather** → `/newbot` → copy the token → `npx wrangler secret put TELEGRAM_BOT_TOKEN`.
2. Point the bot at the Worker (run in your own terminal):
   ```bash
   curl "https://api.telegram.org/bot$TOKEN/setWebhook" \
     -d "url=https://paisa-watch.<you>.workers.dev/v1/telegram" -d "secret_token=$TELEGRAM_WEBHOOK_SECRET"
   ```
3. Send `/whoami` to your bot → it replies with your chat id (only works until a chat id is set) → `npx wrangler secret put TELEGRAM_CHAT_ID`.
4. Send `/status` — you should get a reply.

## 3. Your settings
Set personal values (used for transfer/salary/rent detection). Example — adjust to how your bank prints them:
```bash
npx wrangler d1 execute paisa-watch --remote --command "INSERT OR REPLACE INTO settings (key,value) VALUES
 ('ownNames','[\"YOUR NAME AS PRINTED\"]'),
 ('employerPatterns','[\"EMPLOYER NAME\"]'),
 ('rentPatterns','[\"LANDLORD NAME\"]'),
 ('cycleLimitPaise','15000000')"
```

## 4. Gmail poller (Apps Script)
1. Open https://script.google.com → New project → name it "Paisa Watch".
2. Paste `apps-script/Code.gs`. Project Settings → tick "Show appsscript.json" → paste `apps-script/appsscript.json`.
3. Project Settings → Script properties: `WORKER_URL`, `GMAIL_HMAC_SECRET` (same value as the Worker).
4. Run `setup` once → approve. Google will warn the app is unverified (it's your own script) → Advanced → continue.
5. Run `backfill` with `'2026/10/01'` repeatedly until the log says `done` (history is stored without alerts).
6. `/status` in Telegram should show Gmail ✅.

## 5. iPhone Shortcuts
Follow [IOS_SHORTCUTS.md](IOS_SHORTCUTS.md). Then make a ₹1 UPI payment and check you get one Telegram ping.

## 6. Make alerts noticeable
Telegram → the bot chat → Notifications → choose a distinct sound. iOS Settings → Focus → each Focus → Apps → allow Telegram (or the bot chat won't break through). Silent mode still silences sounds — that's iOS.

## 6b. Dashboard on your iPhone
1. Send `/dashboard` to your bot → tap the link → **Sign in** (in Safari).
2. Share → **Add to Home Screen**. It opens like an app.
3. Turn on Telegram **two-step verification** (Settings → Privacy and Security) — the dashboard is as safe as your Telegram account.

## 7. Set your plan (2 minutes, in Telegram or the dashboard's Plan tab)
```
/limit 150000            total spending plan per salary cycle (bills + everyday)
/bill Rent 40000 1       name as it appears on the payment, amount, day of month
/bill Fibe 12000 5
/cap Food delivery 5000  optional caps for categories you want to control
/buffer 5000             optional cushion
/left                    check: Safe to Spend = limit − spent − bills due − buffer
```
I'll also suggest recurring payments I notice (once a day, Yes/No).

## 7a. Goals (optional)
`/goal Emergency fund 600000 2027-06`, then on the dashboard (Plan → Goals) enter what's already saved and the payee whose investments count toward it (e.g. ZERODHA). `/plan` shows whether pay-yourself-first covers your goals.

## 7b. Statements
- **SBI:** net banking → Account Statement → choose the period → download as **Excel/CSV** (not PDF) → send the file to your bot → check the preview → **Import**.
- **IDFC FIRST savings:** net banking/app → Statements → download **CSV/Excel** → send to the bot.
- **PDFs (incl. the password-protected IDFC card statement):** nothing to do if they arrive by email — the Gmail poller forwards them and the bot tells you. Or send the PDF to the bot, or pick it in the dashboard. Then dashboard → More → Import → type the PDF password there (it never leaves your phone) → preview → Import.
- If you set up the Apps Script before this feature, paste the new `apps-script/Code.gs` again (it adds `pollStatements`).

## 8. Send parser samples (important)
Copy 3–5 recent SBI SMS and 3–5 IDFC savings SMS (debit and credit), **replace account digits and names**, and add them to `test/helpers.ts` fixtures, or paste them to Claude. The IDFC savings parser is a guess until then.
