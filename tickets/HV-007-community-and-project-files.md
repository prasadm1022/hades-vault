---
id: HV-007
title: Community and project files
phase: P0
epic: foundations
area: root
status: done
priority: p1
depends_on:
  - HV-001
---

## Goal

README, CONTRIBUTING, SECURITY, CODE_OF_CONDUCT, CHANGELOG, issue and PR templates.

## Acceptance criteria

- [x] README states what works today, what is simulated, and that the project is pre-release and unreviewed
- [x] SECURITY.md explains private vulnerability reporting
- [x] CONTRIBUTING explains tickets, tests and the license policy

## Notes

`README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md` and `THIRD_PARTY_NOTICES.md` are at the root, with issue and pull request templates under `.github/`. The README's status table is a snapshot computed from the tickets (dated in the file); refresh it when tickets finish. `SECURITY.md` points to GitHub's private vulnerability reporting, which has to be switched on in the repository settings before the repository is public (HV-123), and gives a fallback if the button is missing.

## Progress

- 2026-12-01 done: root project files written and checked
