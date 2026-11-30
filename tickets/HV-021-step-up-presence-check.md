---
id: HV-021
title: Step-up presence check
phase: P1
epic: vaultd
area: packages/vaultd
status: in-progress
priority: p0
depends_on:
  - HV-020
gate: P1
---

## Goal

Reserved approvals need a fresh proof of presence: passphrase re-entry or a TOTP code.

## Acceptance criteria

- [ ] RFC 6238 test vectors pass
- [ ] Approving a card that requires step-up without it is refused
- [ ] Rate limiting and lockout after repeated failures
- [ ] Verifier is constant-time

## Progress

- 2026-11-29 in-progress
