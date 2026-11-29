---
id: HV-011
title: Vault crypto primitives
phase: P1
epic: vault
area: packages/vault
status: done
priority: p0
depends_on:
  - HV-003
gate: P1
---

## Goal

AES-256-GCM authenticated encryption, HKDF key derivation, Argon2id passphrase hashing (hash-wasm), constant-time comparison and secure randomness.

## Acceptance criteria

- [x] Known-answer tests for AEAD, HKDF and Argon2id
- [x] Any change to ciphertext, nonce or associated data is rejected
- [x] Argon2id parameters have a floor that cannot be configured below
- [x] Nonces are never reused under one key (random 96-bit with counter guard in tests)

## Progress

- 2026-11-29 in-progress
- 2026-11-29 done: AES-GCM, HKDF, HMAC, Ed25519, Argon2id with floor; KATs pass
