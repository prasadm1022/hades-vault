---
id: HV-017
title: Hash-chained audit log
phase: P1
epic: vault
area: packages/vault
status: done
priority: p0
depends_on:
  - HV-014
  - HV-012
gate: P1
---

## Goal

Append-only audit entries chained by hash, with signed checkpoints and a verifier.

## Acceptance criteria

- [x] Editing, deleting or reordering any entry is detected by `verifyChain`
- [x] Concurrent appends are serialised
- [x] Checkpoints signed with the audit key
- [x] Export to JSON lines

## Progress

- 2026-11-30 in-progress
- 2026-11-30 done: sealed hash chain, signed head and checkpoints, verifyChain tamper matrix, JSONL export
