---
id: HV-022
title: Kill switch
phase: P1
epic: vaultd
area: packages/vaultd
status: todo
priority: p0
depends_on:
  - HV-019
gate: P1
---

## Goal

One call revokes every outstanding token and refuses new ones until the user resets with step-up.

## Acceptance criteria

- [ ] After the switch every gateway and egress call is denied
- [ ] Reset requires step-up
- [ ] Both events are audited
