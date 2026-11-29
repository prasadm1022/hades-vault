---
id: HV-003
title: Core schemas and ports
phase: P0
epic: foundations
area: packages/schemas
status: done
priority: p0
depends_on:
  - HV-001
gate: P0
---

## Goal

zod schemas for org, work, traces, skills, vault objects and the port interfaces every package builds against.

## Acceptance criteria

- [x] Trace schema frozen at version 1
- [x] Money is integer minor units as a decimal string
- [x] `canonicalJson` and `hashArgs` are the only hashing helpers for receipts and the audit chain
- [x] Ports exist for audit, approvals, tokens, gateway, egress, agent runner and model calls

## Progress

- 2026-11-29 done: built in the initial scaffold
