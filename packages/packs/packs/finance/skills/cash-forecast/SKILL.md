---
name: cash-forecast
description: Build a short-range cash forecast and a budget-versus-actual variance report from the ledger, due dates and stated assumptions, with a base, a low and a high case. Use for FP&A questions such as runway, the next quarter's cash or why a month missed its budget. It forecasts; it never moves cash.
license: MIT
version: 0.1.0
requires:
  tools: [ledger.read, ledger.close-pack, fs.read, fs.list, fs.search, fs.write]
  hosts: []
  classes: [read, write-local]
task-types:
  - finance.forecast
---

# Cash forecast and variance

A forecast is a model of stated assumptions, not a promise. Show the arithmetic and the assumptions so the CEO can change them.

## Steps

1. Name the horizon (for example 13 weeks), the currency and the cash accounts. Take opening balances from the ledger (`ledger.read`) and say the date they are as of.
2. Inflows: receivables with due dates from the books, and expected receipts the CEO stated with the source. Outflows: payables with due dates, payment drafts waiting for the CEO, and recurring costs seen in the last three months. Place each item in the week it is due and say how you assumed lateness, if at all.
3. Build three cases. Base uses the dates as stated. Low delays inflows by two weeks and drops any inflow without a source. High uses the dates as stated and adds nothing you cannot source. Show the lowest balance and the week it falls in for each case.
4. Variance: for a closed month take the budget and actual from the close pack (`ledger.close-pack`) and list accounts whose difference is more than 10% and more than the materiality the CEO gave you. For each, say the cause only if the journal shows it; otherwise say it is unexplained.
5. Write `finance/forecast-<date>.md` with the table, the assumptions list, the three cases and the open questions. Every figure cites its source file or ledger query.

## Rules

- One currency per table; never convert, because the ledger holds no exchange rates.
- A recorded payment draft is not a payment until the ledger shows it settled. Treat it as an expected outflow, nothing more.
- No advice on financing, investing or tax. Say what the numbers show and where they are weak.
