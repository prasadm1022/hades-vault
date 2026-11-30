---
id: HV-019
title: Capability tokens and grant narrowing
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

Expiring ed25519-signed tokens carrying grants; the effective grant is the intersection of every layer.

## Acceptance criteria

- [ ] Property tests (fast-check): the intersection of layers is never wider than any layer
- [ ] Glob-aware tool matching; constraints (roots, hosts, call caps) intersect too
- [ ] Expired, revoked, tampered and wrong-key tokens are refused
- [ ] Agents cannot edit their own policy

## Progress

- 2026-11-29 in-progress
