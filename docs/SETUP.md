# Setup

## Fast path (≈10 minutes)
```bash
npm install
npm run setup            # Cloudflare login, database, secrets, deploy, Telegram bot, your plan
npm run setup -- --check # verify everything is wired up
```
It deploys first, then sets secrets (including the keys for iPhone notifications), saves your plan, and prints the iPhone Shortcut token, the Apps Script secret and a **one-time Face ID setup link** — save the first two in your password manager. Re-running is safe: existing secrets are kept (`--rotate` regenerates them). Telegram is optional (`npm run setup -- --telegram`). Then: **§2 Face ID + notifications**, **§4 Apps Script**, **docs/IOS_SHORTCUTS.md**.

Interrupted before the end? The tokens were generated but not shown — run `npm run setup -- --rotate` to get new ones.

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

## 2. Face ID and iPhone notifications
1. `npm run pair` (or the end of `npm run setup`) prints a link like `https://paisa-watch.<you>.workers.dev/#/pair?t=…`. It works **once, for 60 minutes**.
2. Open it in **Safari on your iPhone** (AirDrop it to yourself) → **Set up Face ID**. The passkey is saved in iCloud Keychain; only its public key goes to the Worker.
3. Safari → **Share → Add to Home Screen** → Add. iPhone notifications only work from the Home Screen app (iOS 16.4+).
4. Open **Paisa** from the Home Screen → **Sign in with Face ID** → **Turn on notifications** → Allow. You get a test notification.
5. More → Face ID devices → **Add a device** makes a 15-minute link for an iPad or a second phone.

Optional, manual-setup equivalent of the keys `npm run setup` creates:
```bash
node -e 'const k=require("crypto").generateKeyPairSync("ec",{namedCurve:"prime256v1"}).privateKey.export({format:"jwk"});const b=x=>Buffer.from(x,"base64url");console.log("VAPID_PUBLIC_KEY="+Buffer.concat([Buffer.from([4]),b(k.x),b(k.y)]).toString("base64url"));console.log("VAPID_PRIVATE_KEY="+k.d)'
npx wrangler secret put VAPID_PUBLIC_KEY; npx wrangler secret put VAPID_PRIVATE_KEY
npx wrangler secret put VAPID_SUBJECT      # your Worker URL, e.g. https://paisa-watch.<you>.workers.dev
```

### Optional: Telegram bot as well
`npm run setup -- --telegram`, or by hand:
1. In Telegram, message **@BotFather** → `/newbot` → copy the token → `npx wrangler secret put TELEGRAM_BOT_TOKEN`; generate and set `TELEGRAM_WEBHOOK_SECRET`.
2. `curl "https://api.telegram.org/bot$TOKEN/setWebhook" -d "url=https://paisa-watch.<you>.workers.dev/v1/telegram" -d "secret_token=$TELEGRAM_WEBHOOK_SECRET"`
3. Send `/whoami` to the bot → `npx wrangler secret put TELEGRAM_CHAT_ID`. Alerts then go to both the iPhone and Telegram.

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
**Quick way:** turn on the Apps Script API once at https://script.google.com/home/usersettings, then run `npm run gmail`.
It signs you in to Google (`clasp`), makes a fresh `GMAIL_HMAC_SECRET` (saved to Cloudflare and to the git-ignored
`apps-script/Local.gs`, never printed), creates the "Paisa Watch" script and uploads it. Then open the script, choose
`setup` → Run → approve (step 4 below). **Manual way:**
1. Open https://script.google.com → New project → name it "Paisa Watch".
2. Paste `apps-script/Code.gs`. Project Settings → tick "Show appsscript.json" → paste `apps-script/appsscript.json`.
3. Project Settings → Script properties: `WORKER_URL`, `GMAIL_HMAC_SECRET` (same value as the Worker).
4. Run `setup` once → approve. Google will warn the app is unverified (it's your own script) → Advanced → continue.
5. Run `backfill` with `'2026/10/01'` repeatedly until the log says `done` (history is stored without alerts).
6. Dashboard → More → Status should show Gmail ✅.

## 5. iPhone Shortcuts
Follow [IOS_SHORTCUTS.md](IOS_SHORTCUTS.md). Then make a ₹1 UPI payment and check you get one notification.

## 6. Make alerts noticeable
iPhone Settings → Notifications → **Paisa**: Allow, Sounds on, Banner style **Persistent** (stays until you swipe). Settings → Focus → each Focus → Apps → add **Paisa**, or over-limit alerts won't break through. Quiet alerts (normal payments) arrive without sound; loud ones (thresholds, over the limit) with sound.

## 7. Set your plan (2 minutes, in the dashboard's Plan tab — or Telegram if connected)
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
