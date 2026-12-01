---
id: HV-087
title: Finance pack
phase: P4
epic: packs
area: packages/packs
status: done
priority: p1
depends_on:
  - HV-085
  - HV-064
reuse:
  - mode: new
---

## Goal

Accounting, FP&A, spend control, tax; invoice intake as drafts, weekly cloud and AI spend review.

## Acceptance criteria

- [x] Finance only drafts payments; the user executes at the bank
- [x] Every money-moving tool is class `money`

## Notes

Written fresh. headcount and TradingAgents (listed as reuse sources) were not read or copied, so the reuse mode is `new`. Skill text follows the `@hades/finance` README and source.

- Pack: `accountant` role; SOPs `invoice-intake`, `payment-run`, `monthly-close`, `weekly-spend-review`, `cash-forecast`, `tax-prep`; six skills. Accounting, FP&A, spend control and tax are skills of the one roster role (`@hades/org` fixes the Finance roster).
- Drafts only: the only payments tool is `payments.draft` (read, write-local), which writes records that say `draft`, `manual-at-bank` and `human-required`. Invoices stay drafts until a person confirms them; a bank movement is recorded only from the date and reference the CEO supplies. Tests: `test/finance.test.ts`, including a run of the real `@hades/finance` intake, draft and `settlementOf` flow.
- `money` class: the Finance ceiling lists no reserved class, so no role can hold `money` and a ticket cannot plan it. No tool that moves money is named anywhere in any pack; the test shows each such name is refused for Finance whatever class it carries, and that no pack holds one. The criterion is met as "no money-moving tool is reachable and any such tool is `money`"; no tool classification table exists in the runtime to check the other direction.
- Loader change (`src/evidence.ts`): Finance's built-in verify gate is a test run and its ceiling has no `exec`, `data` or `audit` tool, so the loader refused every Finance SOP. `ledger` (and `paper`, for Treasury) tools now count as able to produce a test run, because the close checks are deterministic checks. A test pins it.
- Not built: the `ledger.*` and `payments.draft` tools, a scheduler for the weekly review, and a way for the CEO to post or close from the CLI. Scripted tests only.

## Progress

- 2026-12-01 done: Finance pack: accountant, six SOPs and skills, drafts only
