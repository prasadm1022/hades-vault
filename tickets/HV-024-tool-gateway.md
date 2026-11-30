---
id: HV-024
title: Tool gateway
phase: P1
epic: vaultd
area: packages/vaultd
status: in-progress
priority: p0
depends_on:
  - HV-019
  - HV-020
  - HV-023
  - HV-017
gate: P1
---

## Goal

Policy decision point for every tool call: token, grants, action class against taint, receipts, per-run caps, audit.

## Acceptance criteria

- [ ] Matrix test over action class, taint and receipt presence
- [ ] Every external write has a valid single-use receipt (100% coverage check)
- [ ] Every denial is audited with its reason
- [ ] Tainted runs cannot use reserved classes

## Progress

- 2026-11-29 in-progress
