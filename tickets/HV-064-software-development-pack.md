---
id: HV-064
title: Software Development pack
phase: P2
epic: packs
area: packages/packs
status: in-progress
priority: p0
depends_on:
  - HV-048
  - HV-040
gate: P2
reuse:
  - mode: copy
    source: superpowers
  - mode: adapt
    source: superpowers
  - mode: adapt
    source: 100x-engineer-skill
  - mode: adapt
    source: skylos
---

## Goal

Role templates, SOPs and skills for feature and maintenance teams: TDD, debugging, review, issue to draft PR, PR review assistant, nightly smoke test.

## Acceptance criteria

- [ ] Every skill passes the validator, scanner and license check
- [ ] Skills declare the tools and classes they need
- [ ] Pipelines are data the SOP engine can run

## Progress

- 2026-11-30 in-progress
