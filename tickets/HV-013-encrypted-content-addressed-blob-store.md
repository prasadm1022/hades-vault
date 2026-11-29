---
id: HV-013
title: Encrypted content-addressed blob store
phase: P1
epic: vault
area: packages/vault
status: todo
priority: p1
depends_on:
  - HV-012
reuse:
  - mode: adapt
    source: craft-libs
---

## Goal

Store artifacts as encrypted blobs addressed by a keyed hash of the plaintext, written atomically.

## Acceptance criteria

- [ ] Crash-safe writes (temp file, fsync, rename)
- [ ] Integrity verified on every read
- [ ] Address is an HMAC under the artifacts key so equality of content does not leak
- [ ] Garbage collection of unreferenced blobs
