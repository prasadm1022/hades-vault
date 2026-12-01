---
id: HV-015
title: Secret store and handles
phase: P1
epic: vault
area: packages/vault
status: done
priority: p0
depends_on:
  - HV-014
  - HV-012
gate: P1
reuse:
  - mode: reference
    source: paperclip
---

## Goal

Store, rotate and delete secrets; agents see only `hv-secret://` handles.

## Acceptance criteria

- [x] No list or read API returns a secret value
- [x] A secret can be bound to the hosts it may be sent to
- [x] Rotation keeps the handle stable
- [x] Every access is audited

## Progress

- 2026-11-30 in-progress
- 2026-11-30 done: sealed payload secrets, host binding, rotation, atomic audit; values only via resolveForHost
