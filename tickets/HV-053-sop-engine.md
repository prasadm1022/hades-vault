---
id: HV-053
title: SOP engine
phase: P2
epic: org
area: packages/org
status: in-progress
priority: p0
depends_on:
  - HV-052
  - HV-050
gate: P2
---

## Goal

Every team runs brief, plan, build, verify, review, deliver, retro with evidence gates and at most 3 fix rounds.

## Acceptance criteria

- [ ] A stage cannot advance without its required evidence
- [ ] The fourth failed fix round escalates instead of retrying
- [ ] State is persisted so a crash resumes at the same stage
- [ ] Stages call `AgentRunnerPort`; tests use scripted runners

## Progress

- 2026-11-29 in-progress
