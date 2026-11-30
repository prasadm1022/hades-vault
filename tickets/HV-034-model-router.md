---
id: HV-034
title: Model router
phase: P1
epic: runtime
area: packages/runtime
status: in-progress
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

- [ ] Selection is a pure function of its inputs and is unit tested
- [ ] Automatic fallback when a tier fails
- [ ] Graduation level changes take effect on the next run

## Progress

- 2026-11-29 in-progress
