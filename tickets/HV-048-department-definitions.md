---
id: HV-048
title: Department definitions
phase: P2
epic: org
area: packages/org
status: done
priority: p0
depends_on:
  - HV-003
gate: P2
---

## Goal

The 13 departments as typed data: wave, arrival week, teams, roles, guardrails, veto power and hands ceiling.

## Acceptance criteria

- [x] Security and Legal and QA & Audit can veto; only the user can override
- [x] No department ceiling includes a reserved class without an approval requirement
- [x] Treasury & Trading ceiling excludes withdraw-capable credentials
- [x] Waves match the plan: week 14, 28, 38

## Notes

Executive Office, Software Development, R&D and HR first; Ops, Security, Finance, QA & Audit, Data second; Legal, Marketing, Trading third.

- Tests: test/departments.test.ts (13 departments valid against the shared schema, veto holders, reserved classes in ceilings always listed as needing approval, Treasury & Trading on paper tools only, waves at weeks 14, 28 and 38, task type naming) and test/veto.test.ts (every department tried: only the three holders can veto; only a user card overrides).

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/org/test; see Notes
