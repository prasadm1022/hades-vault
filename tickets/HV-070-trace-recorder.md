---
id: HV-070
title: Trace recorder
phase: P3
epic: learning
area: packages/learning
status: todo
priority: p0
depends_on:
  - HV-039
  - HV-016
  - HV-005
gate: P3
---

## Goal

Turn run events into scrubbed traces (schema v1) and store them encrypted, honouring the provider-terms gate.

## Acceptance criteria

- [ ] Traces are scrubbed before storage; a planted secret never reaches disk
- [ ] `trainingAllowed` follows the terms gate and taint
- [ ] Retention policy configurable
