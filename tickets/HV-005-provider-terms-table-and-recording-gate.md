---
id: HV-005
title: Provider terms table and recording gate
phase: P0
epic: legal
area: packages/learning
status: in-progress
priority: p0
depends_on:
  - HV-003
gate: P0
---

## Goal

A data table of teacher providers and plans (Claude Code, Codex, Qoder, open-weight models) with the terms facts that matter for learning, and a gate that refuses to record a teacher run for learning until counsel has approved that provider and plan.

## Acceptance criteria

- [ ] Table covers Claude Code, Codex, Qoder and open-weight teachers, every closed provider defaulting to `counselApproved: false`
- [ ] `canRecordForLearning(executor)` returns a reason when blocked
- [ ] Open-weight and company-generated work are allowed by default
- [ ] Table cites the source URL and an as-of date for every row

## Progress

- 2026-11-30 in-progress
