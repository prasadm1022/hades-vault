---
id: HV-054
title: Budget manager
phase: P2
epic: org
area: packages/org
status: in-progress
priority: p1
depends_on:
  - HV-047
gate: P2
---

## Goal

Monthly envelopes per department; the core may move budget within ±20% per move and ≤20% cumulative per department per month; everything else needs the user.

## Acceptance criteria

- [ ] Property tests: no sequence of moves exceeds the monthly cap
- [ ] Spend is checked before a run starts
- [ ] Budget increases create approval cards

## Progress

- 2026-11-29 in-progress
