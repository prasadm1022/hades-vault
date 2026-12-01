---
id: HV-038
title: Failure-loop guard and tool pruning
phase: P1
epic: runtime
area: packages/runtime
status: done
priority: p2
depends_on:
  - HV-031
reuse:
  - mode: reference
    source: TokenEconomizer
---

## Goal

Detect repeated identical failures and stop or escalate; drop unused tool specs from the context.

## Acceptance criteria

- [x] Three identical failures trigger escalation
- [x] Pruning never removes a tool the skill requires

## Notes

- Tests: test/guard.test.ts (units and a property test) and test/agent.test.ts (the loop stops, emits a guard event and reports reason loop-guard; pruning keeps required tools).

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/runtime/test; see Notes
