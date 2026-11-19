# Budget rules

## Salary cycle
- Starts on `salaryDay` (default 29) and ends the day before the next start.
- Months without that day (`shortMonthRule`): `last_day` (default; Feb 28/29 starts the cycle) or `next_month_first`. Changeable in `settings`.
- Phase 1 uses the **expected** date. Phase 3 will start the cycle on the **actual** salary credit when it arrives early/late.

## Cash outflow (what the limit measures)
`outflow = Σ expense debits + Σ debt_payment debits − Σ refund/reversal credits` for transactions in the cycle (not void).
Excluded: transfers between your accounts, credit-card bill payments, investments, income. One SQL expression (`budget.OUTFLOW_SQL`) and one TS function (`classify.outflowEffect`) define it; tests keep them identical.

## Phase 1 metrics
- `remaining = limit − outflow` (negative = over plan)
- `daily allowance = max(0, floor(remaining / days left incl. today))`
- `projection = outflow / days elapsed × cycle length` — shown only from day 4, always labelled an **estimate**.

## Safe to Spend (Phase 3 — formula fixed now)
```
safe_to_spend = limit_controllable
              − controllable_outflow_so_far
              − unpaid_planned_obligations_this_cycle   (rent/EMI/subscriptions not yet seen as paid)
              − buffer
```
Obligations already matched to a payment this cycle are not subtracted again. Savings are reserved outside the limit ("pay yourself first" on salary day).

## Defaults (all configurable)
`cycleLimitPaise` 1,50,000 ₹ · thresholds 50/75/90/100 % · live window 2 days.
