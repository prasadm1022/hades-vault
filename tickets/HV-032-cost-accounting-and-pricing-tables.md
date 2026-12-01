---
id: HV-032
title: Cost accounting and pricing tables
phase: P1
epic: runtime
area: packages/runtime
status: done
priority: p1
depends_on:
  - HV-027
reuse:
  - mode: reference
    source: ccusage
---

## Goal

Price a usage record, track spend per run, employee, department and month, and project burn rate.

## Acceptance criteria

- [x] Pricing table is data with source and as-of date, and unknown models fail loudly
- [x] Money math uses integers (micro-dollars)
- [x] Burn-rate projection feeds budget checks

## Notes

- Tests: test/cost.test.ts (exact integer micro-dollar pricing with rounding up, property tests, ledger totals, burn-rate projection feeding budget checks).
- Every entry in src/cost/pricing.json has a source and as-of date and is flagged `verify: true`. The figures have not been checked against the providers' pricing pages and must be before budgets are relied on.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/runtime/test; see Notes
