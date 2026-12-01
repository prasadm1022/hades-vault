---
id: HV-009
title: Claude skill and knowledge folders
phase: P0
epic: foundations
area: .claude
status: done
priority: p1
depends_on:
  - HV-001
---

## Goal

`CLAUDE.md`, `.claude/skills/*` for contributors and `knowledge/` holding the survey, architecture, policies and decisions so future sessions start with context.

## Acceptance criteria

- [x] Skills cover development workflow, ticket workflow, skill authoring, security invariants, adding a department and license policy
- [x] `knowledge/` has the sanitized survey, architecture, ADRs, glossary and runbooks
- [x] No personal data or local paths in either folder

## Notes

`.claude/skills/` holds six skills (`hades-dev`, `hades-tickets`, `hades-skill-authoring`, `hades-security-invariants`, `hades-add-department`, `hades-license-policy`), plus a security reviewer agent and the `/next-ticket` command. `knowledge/README.md` indexes the survey, plan, architecture, ADRs, policies, threat model, glossary and runbooks. Checked on 2026-12-01 by search: no personal name, personal address or local path in `knowledge/` or `.claude/`. The one hit is the search pattern in `knowledge/runbooks/release.md` that the pre-release audit (HV-121) uses, and `THIRD_PARTY_NOTICES.md` (outside both folders) reproduces the addresses that third-party authors put in their own license texts.

## Progress

- 2026-12-01 done: skills, knowledge folders and no personal data
