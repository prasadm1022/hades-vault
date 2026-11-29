---
id: HV-100
title: "Gate P4: three-department goal, veto and clean audit"
phase: P4
epic: gates
area: packages/evals
status: todo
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

- [ ] A three-department scripted goal completes
- [ ] A Security veto holds until the user overrides
- [ ] The close pack balances
- [ ] Audit chain verifies after a simulated 14-day run on a fake clock
- [ ] Report states that a real 14-day soak is still outstanding
