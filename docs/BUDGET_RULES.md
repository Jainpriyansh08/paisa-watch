# Budget rules

All numbers come from the ledger; every formula below is implemented in `src/budget.ts` / `src/cycle.ts` and tested.

## Salary cycle
- Expected boundary: `salaryDay` (default 29). Months without that day: `shortMonthRule` = `last_day` (default) or `next_month_first`.
- **Actual boundary:** a salary credit landing within ±`salaryWindowDays` (default 5) of the expected date moves the boundary to the day it landed.
  - Early (e.g. 26th) → the new cycle starts on the 26th.
  - Late (e.g. 2nd) → the old cycle stays open until it lands; days in between are re-assigned when it does.
- **What counts as salary:** income matching `employerPatterns`, or any credit into savings ≥ 80% of `expectedSalaryPaise` (default ₹3,00,000).

## Cash outflow (what the plan measures)
`outflow = Σ expense debits + Σ debt_payment (EMI) debits − Σ refunds/reversals` in the cycle (not void).
Excluded: transfers between your accounts, credit-card bill payments, investments, income.

## Bills (obligations)
Tracked recurring payments (`/bill`, or confirmed suggestions). A bill counts as **paid** for the cycle when a debit in the cycle matches it:
- payee contains the bill's name, **or** (when the payment has no payee) it's in the bill's category (Rent, Loan EMI, Subscriptions, Utilities, Investments);
- amount within ±15% (closest amount wins);
- one payment pays at most one bill, and one bill takes at most one payment.
SIP/investment bills are savings: they're tracked but not part of the spending plan.

## Safe to Spend
```
safe_to_spend   = limit − outflow_so_far − unpaid_bills_in_plan − buffer
daily_allowance = max(0, floor(safe_to_spend / days_left_including_today))
```
- A paid bill is in `outflow` and drops out of `unpaid_bills` — never subtracted twice (tested).
- `/left` shows each term so you can check it by hand.

## Projection (always labelled "estimate")
`projected = outflow + unpaid_bills + (outflow − paid_bills) / days_elapsed × (days_left − 1)` — everyday spending pace extended to cycle end, plus bills still to come. Not shown in the first 3 days.

## Category caps
`/cap <category> <amount>` per cycle. 80% (`categoryWarnAt`) → loud heads-up. Over the cap → loud on every payment in that category (strict, default).

## Defaults (all configurable via Telegram or `settings`)
| Setting | Default | Change with |
|---|---|---|
| `cycleLimitPaise` | ₹1,50,000 | `/limit 140000` |
| `bufferPaise` | ₹0 | `/buffer 5000` |
| `thresholds` | 50/75/90/100 % | settings |
| `pauseThresholdPaise` | ₹5,000 | settings |
| `expectedSalaryPaise` | ₹3,00,000 | settings |
