---
id: HV-011
title: Vault crypto primitives
phase: P1
epic: vault
area: packages/vault
status: todo
priority: p0
depends_on:
  - HV-003
gate: P1
---

## Goal

AES-256-GCM authenticated encryption, HKDF key derivation, Argon2id passphrase hashing (hash-wasm), constant-time comparison and secure randomness.

## Acceptance criteria

- [ ] Known-answer tests for AEAD, HKDF and Argon2id
- [ ] Any change to ciphertext, nonce or associated data is rejected
- [ ] Argon2id parameters have a floor that cannot be configured below
- [ ] Nonces are never reused under one key (random 96-bit with counter guard in tests)
