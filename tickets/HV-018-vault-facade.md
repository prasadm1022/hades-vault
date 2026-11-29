---
id: HV-018
title: Vault facade
phase: P1
epic: vault
area: packages/vault
status: todo
priority: p0
depends_on:
  - HV-013
  - HV-015
  - HV-016
  - HV-017
gate: P1
---

## Goal

A single `Vault.open(dir, unlock)` object that exposes the stores and implements `AuditPort`, ready for vaultd.

## Acceptance criteria

- [ ] Opening a vault creates the folder layout, keystore and database
- [ ] Integration test: init, unlock, store a secret, write a blob, append audit entries, reopen
- [ ] README documents the on-disk layout and what is and is not encrypted
