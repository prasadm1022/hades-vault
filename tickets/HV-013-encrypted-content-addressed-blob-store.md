---
id: HV-013
title: Encrypted content-addressed blob store
phase: P1
epic: vault
area: packages/vault
status: done
priority: p1
depends_on:
  - HV-012
reuse:
  - mode: reference
    source: craft-libs
---

## Goal

Store artifacts as encrypted blobs addressed by a keyed hash of the plaintext, written atomically.

## Acceptance criteria

- [x] Crash-safe writes (temp file, fsync, rename)
- [x] Integrity verified on every read
- [x] Address is an HMAC under the artifacts key so equality of content does not leak
- [x] Garbage collection of unreferenced blobs

## Progress

- 2026-11-30 in-progress
- 2026-11-30 done: keyed-address encrypted blobs, atomic writes, mark-sweep GC
