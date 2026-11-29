---
id: HV-002
title: License policy and CI enforcement
phase: P0
epic: foundations
area: scripts
status: in-progress
priority: p0
depends_on:
  - HV-001
gate: P0
---

## Goal

The project ships as MIT. Vendored code must be permissive and carry provenance; copyleft code only runs as a separate pinned sidecar.

## Acceptance criteria

- [ ] CI rejects a planted GPL file (tested in `scripts/check-license.test.mjs`)
- [ ] Vendored code requires `ORIGIN.json` and the upstream LICENSE
- [ ] Every skill in a pack declares a permissive `license:`
- [ ] Policy written up in `knowledge/policies/license-and-reuse.md`
- [ ] `THIRD_PARTY_NOTICES.md` lists every vendored or adapted component

## Notes

The survey recommended Apache-2.0; the owner chose MIT. MIT can include Apache-2.0 files as long as their notices and headers stay intact.
