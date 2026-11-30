---
id: HV-005
title: Provider terms table and recording gate
phase: P0
epic: legal
area: packages/learning
status: done
priority: p0
depends_on:
  - HV-003
gate: P0
---

## Goal

A data table of teacher providers and plans (Claude Code, Codex, Qoder, open-weight models) with the terms facts that matter for learning, and a gate that refuses to record a teacher run for learning until counsel has approved that provider and plan.

## Acceptance criteria

- [x] Table covers Claude Code, Codex, Qoder and open-weight teachers, every closed provider defaulting to `counselApproved: false`
- [x] `canRecordForLearning(executor)` returns a reason when blocked
- [x] Open-weight and company-generated work are allowed by default
- [x] Table cites the source URL and an as-of date for every row

## Progress

- 2026-11-30 in-progress

## Notes

- Code: `packages/learning/src/terms.ts`; tests: `packages/learning/test/terms.test.ts` (15 tests).
- The table records where the terms live and when they were looked at; it does not summarise them. `automationAllowed` and `distillationAllowed` stay `unknown` for closed providers until counsel (HV-006, blocked on an outside party) decides. The Qoder rows point at the site root until counsel confirms the exact terms page.
- Open-weight models hosted by a third party are blocked like closed providers (the host's terms apply). A counsel approval older than the row's as-of date is treated as stale.
- 2026-11-30 done: terms table, recording gate, 15 tests
