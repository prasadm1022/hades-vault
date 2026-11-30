---
id: HV-054
title: Budget manager
phase: P2
epic: org
area: packages/org
status: done
priority: p1
depends_on:
  - HV-047
gate: P2
---

## Goal

Monthly envelopes per department; the core may move budget within ±20% per move and ≤20% cumulative per department per month; everything else needs the user.

## Acceptance criteria

- [x] Property tests: no sequence of moves exceeds the monthly cap
- [x] Spend is checked before a run starts
- [x] Budget increases create approval cards

## Notes

- Tests: test/budget.test.ts, including fast-check property tests over random sequences of moves (20% per move, 20% net per department per month, back-and-forth moves), card handling for moves and increases, and spend checked before a run (also in test/sop-resilience.test.ts).

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/org/test; see Notes
