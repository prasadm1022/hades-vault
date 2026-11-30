---
id: HV-105
title: Paper clock and live-gate checklist
phase: P5
epic: trading
area: packages/trading
status: done
priority: p0
depends_on:
  - HV-092
gate: P5
---

## Goal

Count clean paper days and evaluate the live-trading gates.

## Acceptance criteria

- [x] A clean day is defined and tested
- [x] Checklist: 30 clean days, compliance, jurisdiction check, external review, trade-only keys, named second approver
- [x] Nothing flips to live in code; the checklist only reports

## Notes

- A clean day is defined once (`CLEAN_DAY_DEFINITION`) and each rule is tested in `test/paperclock.test.ts`. "30 clean days" is read as 30 in a row, and the number can be raised but never lowered below 30; the ticket did not say, and this is the stricter reading. Change it if that is wrong.
- `evaluateLiveGates` returns a deep-frozen report with evidence references per gate. `test/livegates.test.ts` checks it holds no functions, that the package exports no live-switch name, and that evidence that is missing, malformed, future-dated or contradictory leaves its gate unmet.
- Not done: attestations are strings, not authenticated, and have no expiry; independence of the reviewer is self-declared. Approval itself belongs to the vault console.

## Progress

- 2026-11-30 done: clean-day definition, paper clock and a report-only live gate checklist
