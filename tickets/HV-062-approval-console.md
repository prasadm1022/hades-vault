---
id: HV-062
title: Approval console
phase: P2
epic: interfaces
area: packages/console
status: in-progress
priority: p0
depends_on:
  - HV-020
  - HV-021
gate: P2
---

## Goal

A local web console served by vaultd: inbox of approval cards, charter confirmation, sign-off, budget, kill switch, with step-up.

## Acceptance criteria

- [ ] No external network assets
- [ ] CSRF protection and a strict content security policy
- [ ] Approvals work only with step-up when the card requires it
- [ ] Keyboard accessible

## Progress

- 2026-11-30 in-progress
