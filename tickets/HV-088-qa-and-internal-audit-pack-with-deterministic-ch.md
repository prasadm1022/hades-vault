---
id: HV-088
title: QA and Internal Audit pack with deterministic checks
phase: P4
epic: packs
area: packages/packs
status: todo
priority: p1
depends_on:
  - HV-057
  - HV-017
---

## Goal

Auditor, eval re-runner and ledger auditor. Audit runs as deterministic vault checks the core cannot change.

## Acceptance criteria

- [ ] Checks: audit chain verifies, every external write has a receipt, budget invariants hold, ledger balances
- [ ] `hades audit` runs them and exits non-zero on failure
- [ ] The core has no tool that edits these checks
