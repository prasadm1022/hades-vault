---
id: HV-053
title: SOP engine
phase: P2
epic: org
area: packages/org
status: done
priority: p0
depends_on:
  - HV-052
  - HV-050
gate: P2
---

## Goal

Every team runs brief, plan, build, verify, review, deliver, retro with evidence gates and at most 3 fix rounds.

## Acceptance criteria

- [x] A stage cannot advance without its required evidence
- [x] The fourth failed fix round escalates instead of retrying
- [x] State is persisted so a crash resumes at the same stage
- [x] Stages call `AgentRunnerPort`; tests use scripted runners

## Notes

- Tests: test/sop.test.ts (the seven stages in order, evidence gates per stage, three fix rounds then escalation, packs can only add strictness) and test/sop-resilience.test.ts (crash resume on another process, stale step protection, approvals, budget, taint, vetoes, retro lessons).
- Every run is driven by a scripted AgentRunnerPort, so these tests cover the engine, not what real agents do.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/org/test; see Notes
