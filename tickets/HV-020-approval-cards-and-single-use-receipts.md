---
id: HV-020
title: Approval cards and single-use receipts
phase: P1
epic: vaultd
area: packages/vaultd
status: in-progress
priority: p0
depends_on:
  - HV-003
gate: P1
---

## Goal

Cards restated from vault data, expiry to deny, receipts bound to the hash of the exact tool and arguments, redeemable once.

## Acceptance criteria

- [ ] A receipt used twice is refused
- [ ] A receipt presented with different arguments is refused
- [ ] Expired cards resolve as denied
- [ ] Second-approver and step-up requirements are enforced when a card asks for them
- [ ] Daily digest of pending cards; weekly count is reported against the target of about 25

## Progress

- 2026-11-29 in-progress
