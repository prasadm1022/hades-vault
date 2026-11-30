---
id: HV-022
title: Kill switch
phase: P1
epic: vaultd
area: packages/vaultd
status: done
priority: p0
depends_on:
  - HV-019
gate: P1
---

## Goal

One call revokes every outstanding token and refuses new ones until the user resets with step-up.

## Acceptance criteria

- [x] After the switch every gateway and egress call is denied
- [x] Reset requires step-up
- [x] Both events are audited

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: kill switch denies every door; reset needs step-up; audited
