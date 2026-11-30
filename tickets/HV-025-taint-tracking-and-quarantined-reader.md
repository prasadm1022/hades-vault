---
id: HV-025
title: Taint tracking and quarantined reader
phase: P1
epic: vaultd
area: packages/vaultd
status: done
priority: p0
depends_on:
  - HV-024
gate: P1
---

## Goal

Content from outside the trust boundary taints the run; a tool-less reader turns hostile content into a schema-checked summary.

## Acceptance criteria

- [x] A tainted run cannot get receipts for reserved classes
- [x] Reader output is validated against a schema and free text is length-capped
- [x] Only a human can clear taint

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: taint tracker and quarantined reader with schema and caps
