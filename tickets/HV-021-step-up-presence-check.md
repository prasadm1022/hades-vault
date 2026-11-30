---
id: HV-021
title: Step-up presence check
phase: P1
epic: vaultd
area: packages/vaultd
status: done
priority: p0
depends_on:
  - HV-020
gate: P1
---

## Goal

Reserved approvals need a fresh proof of presence: passphrase re-entry or a TOTP code.

## Acceptance criteria

- [x] RFC 6238 test vectors pass
- [x] Approving a card that requires step-up without it is refused
- [x] Rate limiting and lockout after repeated failures
- [x] Verifier is constant-time

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: RFC vectors, step-up enforced, lockout and rate limit now persisted, constant-time compare
