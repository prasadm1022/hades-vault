---
id: HV-034
title: Model router
phase: P1
epic: runtime
area: packages/runtime
status: done
priority: p1
depends_on:
  - HV-027
  - HV-032
reuse:
  - mode: reimplement
    source: Switchyard
---

## Goal

Choose teacher, specialist or the employee's own model per task from graduation level, task type, cost and availability. Implements `ModelPort`.

## Acceptance criteria

- [x] Selection is a pure function of its inputs and is unit tested
- [x] Automatic fallback when a tier fails
- [x] Graduation level changes take effect on the next run

## Notes

- Tests: test/router.test.ts (table tests for selectRoutes, a property test, circuit breaker on a fake clock, fallback, cost caps, graduation change on the next call, ModelPort) and test/agent.test.ts (routing inside a run).

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/runtime/test; see Notes
