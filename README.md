# Paisa Watch

A private, single-user money system. It captures every payment from your IDFC FIRST credit cards, SBI (Google Pay UPI) and IDFC FIRST savings, keeps one deduplicated ledger in exact paise, tracks a salary-cycle budget (29th → 28th), and sends iPhone notifications: quietly before the limit, loudly on **every** payment after it. The dashboard opens with Face ID.

```
IDFC card emails ─► Gmail ─► Apps Script poller (5 min, HMAC-signed) ─┐
SBI + IDFC SMS ─► iPhone Shortcuts automation (bearer token) ─────────┼─► Cloudflare Worker ─► D1 (SQLite) ledger
                                                                                                          │
                                                                                ├─► iPhone notifications (Web Push), digests, reviews
                                                                                ├─► Dashboard (Home Screen web app, Face ID sign-in)
                                                                                └─► Telegram bot (optional)
```

| | |
|---|---|
| Status | **Phases 1–4 built and tested locally — not yet deployed.** See [`PROGRESS.md`](PROGRESS.md). |
| Cost | ₹0/month (Cloudflare Workers + D1 free tier, Apps Script, Web Push). |
| Stack | TypeScript Worker, D1, Apps Script, iOS Shortcuts, Web Push + passkeys (no third-party libraries). Telegram Bot API optional. |

## Dashboard
`npm run setup` prints a one-time setup link: open it in Safari on your iPhone, set up Face ID, Add to Home Screen, then turn on notifications (More → Notifications). New phone later: `npm run pair`. Home shows Safe to Spend and how it's calculated; Spending lets you search, fix and add payments; Plan edits your limit, caps, bills and savings goals; More imports statements — including password-protected PDFs, read on your phone so the password never leaves it.

## Ask in plain English (optional Telegram bot)
“How much did I spend on Swiggy this month?” · “Can I afford 5000 on shopping?” · “Show payments above 3000” · “What subscriptions do I have?” · “How much can I spend per day until salary?” · “Where did I overspend this week?” · “How much did I save last cycle?” · “Why is Starbucks categorised as Coffee?”
Answers are computed by rules from the ledger (no AI); anything not understood gets examples instead of a guess.

## Telegram commands (optional: `npm run setup -- --telegram`)

| Daily | Reviews | Plan | Data |
|---|---|---|---|
| `/today` `/left` `/afford 2000` | `/week` `/cycle` `/plan` | `/limit 150000` `/buffer 5000` `/cap Food delivery 5000` `/caps` `/bills` `/bill Rent 40000 1` | `/review` `/import` `/status` `/replay` `/dashboard` |

## Quick start

```bash
npm install
npm test            # 175 unit/integration tests, synthetic data only
npm run typecheck
npm run e2e         # full local system test (43 checks): real Worker + local D1, fake Telegram,
                    # the real Apps Script code in a simulated Google runtime, iPhone Shortcut posts,
                    # cron triggers and the dashboard in a real browser. Needs Playwright + Chromium.
```

Deploying and connecting your accounts: `npm run setup` (guided, ≈10 minutes), then the Apps Script and iPhone steps in [`docs/SETUP.md`](docs/SETUP.md).

## Docs

| Doc | What's in it |
|---|---|
| [PRD](docs/PRD.md) | Problem, goals, acceptance criteria |
| [ARCHITECTURE](docs/ARCHITECTURE.md) | Components and data flow |
| [DECISIONS](docs/DECISIONS.md) | ADRs: why Workers + D1, why Telegram, research findings |
| [DATA_MODEL](docs/DATA_MODEL.md) | Tables and accounting rules |
| [INGESTION](docs/INGESTION.md) | Parsers, deduplication, reconciliation |
| [BUDGET_RULES](docs/BUDGET_RULES.md) | Salary cycle, outflow, safe-to-spend formulas |
| [NOTIFICATIONS](docs/NOTIFICATIONS.md) | When and how you get pinged |
| [SECURITY](docs/SECURITY.md) | Threat model, secrets, privacy |
| [SETUP](docs/SETUP.md) | Deployment guide |
| [IOS_SHORTCUTS](docs/IOS_SHORTCUTS.md) | Exact iPhone automation steps |
| [OPERATIONS](docs/OPERATIONS.md) | Monitoring, backups, recovery |
| [ROADMAP](docs/ROADMAP.md) | Phases and acceptance criteria |
