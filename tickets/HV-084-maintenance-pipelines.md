---
id: HV-084
title: Maintenance pipelines
phase: P4
epic: packs
area: packages/packs
status: done
priority: p1
depends_on:
  - HV-083
---

## Goal

Backlog triage, security scan and fix, dependency-alert resolution.

## Acceptance criteria

- [x] Pipelines are SOP data
- [x] Each produces draft PRs only

## Notes

- Pack `maintenance` (department software-development, no roles of its own): SOPs `backlog-triage`, `security-fix` and `dependency-alert-resolution`, with a skill each. Each runs brief to retro through the real `SopEngine` on a scripted executor (`engine.test.ts`) and resolves for its own task type (`software-development.backlog-triage`, `.security-fix`, `.dependency-update`).
- Draft only (`packs.test.ts`, "maintenance pipelines"): the two skills that open pull requests ask only for `github.pr.draft`, no skill asks for a merge, push, label or comment tool, the deliver stages say never to mark a pull request ready, merge or deploy, and the triage opens none.
- Security scan and fix is split across two departments because neither ceiling holds both `scan.*` and `github.pr.draft`: Security's report is the input and the fix ticket names what to re-scan. Whether the fix worked is for that re-scan to show.
- The triage reads an exported file; no tool in the ceiling reads or changes issues, so closing and labelling stay with people. The dependency skill declares the public registries as hosts, and whether the sandbox applies a host list to a package manager depends on the runtime. Scripted tests only.

## Progress

- 2026-11-30 done: Maintenance pipelines as SOP data; draft PRs only; engine-tested
