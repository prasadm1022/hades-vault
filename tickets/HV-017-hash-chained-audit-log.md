---
id: HV-017
title: Hash-chained audit log
phase: P1
epic: vault
area: packages/vault
status: todo
priority: p0
depends_on:
  - HV-014
  - HV-012
gate: P1
---

## Goal

Append-only audit entries chained by hash, with signed checkpoints and a verifier.

## Acceptance criteria

- [ ] Editing, deleting or reordering any entry is detected by `verifyChain`
- [ ] Concurrent appends are serialised
- [ ] Checkpoints signed with the audit key
- [ ] Export to JSON lines
