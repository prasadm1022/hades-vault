---
id: HV-103
title: Consent and send gate
phase: P5
epic: marketing
area: packages/packs
status: in-progress
priority: p0
depends_on:
  - HV-102
gate: P5
---

## Goal

Consent records, unsubscribe and suppression handling and a gate that refuses sends to anyone without recorded opt-in.

## Acceptance criteria

- [ ] 0 consent violations in the test campaign
- [ ] Suppression list always wins
- [ ] Every send is audited with the consent record id

## Progress

- 2026-12-01 in-progress
