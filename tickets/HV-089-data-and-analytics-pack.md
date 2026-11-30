---
id: HV-089
title: Data and Analytics pack
phase: P4
epic: packs
area: packages/packs
status: done
priority: p2
depends_on:
  - HV-064
---

## Goal

Analytics engineer and data-quality analyst with read-only access.

## Acceptance criteria

- [x] Ceiling has no write classes

## Notes

Partial: the one criterion, "Ceiling has no write classes", is not met, because the ceiling is not in this package. The Data ceiling in `packages/org/src/departments.ts` is `fs.*` and `data.*` with `read` and `write-local`, plus `net.fetch`; dropping the write classes (and `net.fetch` if no Data role needs it) is a change for whoever owns `@hades/org`.

- Pack `data`: role `data-analyst` and two skills, `analytics-report` (analytics engineer) and `data-quality-check` (data-quality analyst), plus SOPs `analytics-report` (department default, `data.analysis`) and `data-quality-review` (`data.pipeline`, `data.quality-check`). Both roles of the ticket are skills of the one roster role.
- Read-only holds in the data of this pack: every grant of the role and every skill request has the class `read` only, there is no write tool and no network tool, and the skills require aggregates, no row-level output, no group under five and identifiers kept out of reports (`packs.test.ts`, "data and analytics guardrails"). Each SOP also runs brief to retro through the real engine on a scripted executor (`engine.test.ts`). None of that stops a different role template from asking for a write class up to the ceiling; only the ceiling change would.
- The role cannot save files, so a report is the run's final text and the evidence summary is short. The `data.*` tools are named inside the ceiling and do not exist yet. Scripted tests only.

## Progress

- 2026-11-30 partial: Read-only pack done; ceiling still has write classes in @hades/org
- 2026-11-30 done: Data ceiling is read-only (fs, data and net.fetch read only); tested in org
