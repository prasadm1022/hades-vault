---
id: HV-012
title: Keystore with passphrase and recovery key
phase: P1
epic: vault
area: packages/vault
status: done
priority: p0
depends_on:
  - HV-011
gate: P1
reuse:
  - mode: reference
    source: paperclip
  - mode: reference
    source: craft-libs
---

## Goal

A master key wrapped by the passphrase and, separately, by a printed recovery key, with one independent key per domain (secrets, memory, knowledge, business, artifacts, audit).

## Acceptance criteria

- [x] Unlock with passphrase or recovery key
- [x] Wrong passphrase fails without revealing which part was wrong
- [x] Passphrase change re-wraps without touching data
- [x] Domain keys are independent: one domain key reveals nothing about another
- [x] `KeyWrapper` interface exists so OS keychain backends can be added (HV-113)

## Progress

- 2026-11-29 in-progress
- 2026-11-29 done: passphrase + recovery-key wrappers, KeyWrapper, HKDF domain keys
