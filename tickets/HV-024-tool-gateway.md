---
id: HV-024
title: Tool gateway
phase: P1
epic: vaultd
area: packages/vaultd
status: done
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

- [x] Matrix test over action class, taint and receipt presence
- [x] Every external write has a valid single-use receipt (100% coverage check)
- [x] Every denial is audited with its reason
- [x] Tainted runs cannot use reserved classes

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: gateway matrix, coverage check, denials audited
