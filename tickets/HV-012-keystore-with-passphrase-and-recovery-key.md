---
id: HV-012
title: Keystore with passphrase and recovery key
phase: P1
epic: vault
area: packages/vault
status: todo
priority: p0
depends_on:
  - HV-011
gate: P1
reuse:
  - mode: adapt
    source: paperclip
  - mode: reference
    source: craft-libs
---

## Goal

A master key wrapped by the passphrase and, separately, by a printed recovery key, with one independent key per domain (secrets, memory, knowledge, business, artifacts, audit).

## Acceptance criteria

- [ ] Unlock with passphrase or recovery key
- [ ] Wrong passphrase fails without revealing which part was wrong
- [ ] Passphrase change re-wraps without touching data
- [ ] Domain keys are independent: one domain key reveals nothing about another
- [ ] `KeyWrapper` interface exists so OS keychain backends can be added (HV-113)
