---
id: HV-051
title: Goal router and cross-department contracts
phase: P2
epic: org
area: packages/org
status: done
priority: p0
depends_on:
  - HV-050
gate: P2
---

## Goal

Route a goal to a lead department with supporting departments; tickets that cross departments carry an explicit contract.

## Acceptance criteria

- [x] Routing is explainable: the decision records its reasons
- [x] Cross-department tickets name provider, consumer and deliverable
- [x] Unroutable goals go to the Executive Office for a user decision

## Notes

- Tests: test/router.test.ts (every match is a reason and the reasons add up to the score, supporting departments, departments that have not arrived, unroutable goals to the Executive Office, ties, determinism, model assistance that adds one point and treats goal text as data), test/decompose.test.ts (contracts name provider, consumer and deliverable) and test/intake.test.ts (the unroutable card).
- Routing is keyword rules with weights; it will misroute goals phrased unlike the rules.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/org/test; see Notes
