# Product requirements

## Problem
Take-home ≈ ₹3,00,000/month (salary on the 29th). Spending is ₹1,50,000+/month with no visibility, heavy credit-card use, and inconsistent saving. Existing apps are dashboards that stop being opened; nothing interrupts spending at the moment it happens.

## Goal
Accuracy first, automation second, actionable control third. Every rupee that leaves is captured once, attributed correctly, and measured against a plan that you see in real time.

## Users
One person, on an iPhone. No multi-tenancy, monetisation or branding.

## Sources (confirmed Nov 2026)
| Account | Live source | Notes |
|---|---|---|
| IDFC FIRST credit cards (two) | Gmail "Debit Alert" emails | No transaction id or time in the email. Refunds and bill-payment emails also arrive. |
| SBI savings (Google Pay UPI) | SMS on the iPhone | 12-digit UPI reference. No SBI emails in Gmail. |
| IDFC FIRST savings (salary, rent, EMI) | SMS; credits also by email | Debits only by SMS. Salary NEFT credit on the 29th. |

## Core loop
Payment → captured → validated → ledger updated (once) → budget recalculated → right-sized notification → (later) behavioural feedback.

## Must-haves (definition of done, from the brief)
1. IDFC card purchase captured from Gmail with no manual entry.
2. Useful Telegram notification.
3. SBI UPI payment captured from SMS via iPhone Shortcuts.
4. Each transaction appears once in the ledger.
5. Overlapping statement upload creates no duplicates.
6. Correct salary-cycle totals and remaining budget.
7. Louder notification for each qualifying purchase once over the limit (within iOS limits).
8. Daily summary and salary-cycle report.
9. Mobile-friendly category correction.
10. Visible failed/stale integrations.
11. Data export; recovery from failed jobs without corrupting the ledger.

## Non-goals
Account Aggregator (needs a regulated FIU licence — see DECISIONS), credential scraping or OTP reading, native iOS app, investment portfolio valuation, multi-user.

## Anti-goals
Double counting (card purchase + bill payment, alert + statement); silent data loss; notification fatigue; LLMs inventing amounts or dates; financial data sent to third parties without consent.

## Initial plan (hypotheses, to be revised with real data)
- Cycle limit for controllable cash outflow: ₹1,50,000 (expenses + EMIs − refunds; excludes investments and transfers).
- Savings target: ₹1,00,000 — validated after one full cycle of real data, after fixed obligations and an emergency buffer.
