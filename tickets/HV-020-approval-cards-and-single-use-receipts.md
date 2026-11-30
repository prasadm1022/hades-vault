---
id: HV-020
title: Approval cards and single-use receipts
phase: P1
epic: vaultd
area: packages/vaultd
status: done
priority: p0
depends_on:
  - HV-003
gate: P1
---

## Goal

Cards restated from vault data, expiry to deny, receipts bound to the hash of the exact tool and arguments, redeemable once.

## Acceptance criteria

- [x] A receipt used twice is refused
- [x] A receipt presented with different arguments is refused
- [x] Expired cards resolve as denied
- [x] Second-approver and step-up requirements are enforced when a card asks for them
- [x] Daily digest of pending cards; weekly count is reported against the target of about 25

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: cards, receipts, step-up and second approver, digest
