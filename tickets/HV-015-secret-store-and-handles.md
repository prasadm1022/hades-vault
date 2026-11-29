---
id: HV-015
title: Secret store and handles
phase: P1
epic: vault
area: packages/vault
status: todo
priority: p0
depends_on:
  - HV-014
  - HV-012
gate: P1
reuse:
  - mode: adapt
    source: paperclip
---

## Goal

Store, rotate and delete secrets; agents see only `hv-secret://` handles.

## Acceptance criteria

- [ ] No list or read API returns a secret value
- [ ] A secret can be bound to the hosts it may be sent to
- [ ] Rotation keeps the handle stable
- [ ] Every access is audited
