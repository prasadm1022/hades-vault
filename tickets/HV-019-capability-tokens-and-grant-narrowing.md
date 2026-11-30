---
id: HV-019
title: Capability tokens and grant narrowing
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

Expiring ed25519-signed tokens carrying grants; the effective grant is the intersection of every layer.

## Acceptance criteria

- [x] Property tests (fast-check): the intersection of layers is never wider than any layer
- [x] Glob-aware tool matching; constraints (roots, hosts, call caps) intersect too
- [x] Expired, revoked, tampered and wrong-key tokens are refused
- [x] Agents cannot edit their own policy

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: tokens, narrowing, matrix and property tests
