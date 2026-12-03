---
id: HV-100
title: "Gate P4: three-department goal, veto and clean audit"
phase: P4
epic: gates
area: packages/evals
status: done
priority: p0
depends_on:
  - HV-083
  - HV-088
  - HV-086
  - HV-091
  - HV-081
gate: P4
---

## Goal

Show a goal spanning three departments completing, a Security veto holding, a balanced close pack and clean audit-chain checks.

## Acceptance criteria

- [x] A three-department scripted goal completes
- [x] A Security veto holds until the user overrides
- [x] The close pack balances
- [x] Audit chain verifies after a simulated 14-day run on a fake clock
- [x] Report states that a real 14-day soak is still outstanding

## Notes

Report: `knowledge/reports/gate-p4.md`. Tests: `packages/evals/test/gate-p4.test.ts` (29) and `p4-p5-oracle.test.ts`.
Scripted providers test the machinery, not model quality, and a scripted fortnight on a fake clock is
not a soak: **a real 14-day soak is still outstanding** (real wall clock, model, load, restarts).

What the gate does not cover: the `hades audit check` command itself (the gate builds the same four
sources from the same `@hades/packs` code; the CLI's wiring is not exported), the Treasury and Legal SOPs
in the loop (the paper desk runs beside the company), cross-currency entries, a person fooled by a card,
a real console UI. Gaps it found: nothing closes a period for the CEO or pins an audit head by itself
(the gate does both as the operator), budgets are not allocated month to month, and a log cut back or
rewritten with recomputed hashes verifies by itself and only a pinned head catches it.

## Progress

- 2026-12-03 in-progress
- 2026-12-03 done: gate P4: 3-department goal, veto held then overridden, close pack balanced, 14-day fake-clock audit passes and fails on 4 tampered logs; real soak outstanding
