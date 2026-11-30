---
id: HV-025
title: Taint tracking and quarantined reader
phase: P1
epic: vaultd
area: packages/vaultd
status: in-progress
priority: p0
depends_on:
  - HV-024
gate: P1
---

## Goal

Content from outside the trust boundary taints the run; a tool-less reader turns hostile content into a schema-checked summary.

## Acceptance criteria

- [ ] A tainted run cannot get receipts for reserved classes
- [ ] Reader output is validated against a schema and free text is length-capped
- [ ] Only a human can clear taint

## Progress

- 2026-11-29 in-progress
