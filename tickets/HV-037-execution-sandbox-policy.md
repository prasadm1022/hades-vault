---
id: HV-037
title: Execution sandbox policy
phase: P1
epic: runtime
area: packages/runtime
status: in-progress
priority: p1
depends_on:
  - HV-036
---

## Goal

Command execution runs in a container when one is available; otherwise every exec asks first.

## Acceptance criteria

- [ ] Policy interface with a container adapter and an ask-first fallback
- [ ] Without a sandbox exec is never silent
- [ ] Network for sidecars only through the egress proxy

## Progress

- 2026-11-29 in-progress
