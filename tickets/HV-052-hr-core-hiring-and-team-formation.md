---
id: HV-052
title: "HR core: hiring and team formation"
phase: P2
epic: org
area: packages/org
status: done
priority: p0
depends_on:
  - HV-048
  - HV-047
gate: P2
---

## Goal

A department head reuses a team or asks HR to staff a new one with a project manager and the roles the work needs. Employees are created from role templates with a brain and hands.

## Acceptance criteria

- [x] Teams are reused when a matching idle team exists
- [x] New employees start at tier `teacher`, level G0 for every task type
- [x] Retire after 2 failed reviews or any guardrail breach (tests)
- [x] Hands are role grants intersected with the department ceiling

## Notes

- Tests: test/hr.test.ts (team reuse and when it does not apply, hiring with rollback, tier teacher and G0 on probation, hands within the department ceiling, never widened afterwards, retirement after two failed reviews or at once on a breach, backfill, dissolving) and test/sop-resilience.test.ts (people).

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/org/test; see Notes
