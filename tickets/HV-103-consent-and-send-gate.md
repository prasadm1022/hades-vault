---
id: HV-103
title: Consent and send gate
phase: P5
epic: marketing
area: packages/packs
status: done
priority: p0
depends_on:
  - HV-102
gate: P5
---

## Goal

Consent records, unsubscribe and suppression handling and a gate that refuses sends to anyone without recorded opt-in.

## Acceptance criteria

- [x] 0 consent violations in the test campaign
- [x] Suppression list always wins
- [x] Every send is audited with the consent record id

## Notes

Code in `packages/packs/src/compliance/consent.ts` (README beside it), 34 tests in `test/compliance-consent.test.ts`: a 300-contact campaign with 0 consent violations (and a check that the counter flags a gate that allows everyone), fast-check properties for suppression and for missing consent, a differential property against a plain reference model, and a refusal path for each reason.

Limits, stated plainly:

- **Every gate decision is audited** (allow and refuse, with the consent record id, a hash of the recipient and the legal approval id) and an allow is only returned after its entry is written. There is no send tool yet, so "every send is audited" holds for the gate's decisions; the tool must call `SendGate.check` right before each hand-off.
- The registry and the Legal ledger are in memory; a deployment needs them in the vault store, append-only.
- The gate is not an approval: sending is class `publish` and still needs a card and a receipt.
- No identity linking across channels, no per-purpose unsubscribe.

## Progress

- 2026-12-01 in-progress
- 2026-12-01 done: consent and send gate, 0 violations in the test campaign
