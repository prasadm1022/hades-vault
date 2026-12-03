---
id: HV-123
title: Make the repository public
phase: REL
epic: release
area: root
status: blocked-external
priority: p0
depends_on:
  - HV-122
---

## Goal

Merge the build branch to the default branch and switch the repository to public.

## Acceptance criteria

- [ ] Default branch holds the new code
- [ ] Repository visibility is public

## Notes

Needs the owner's GitHub access; see the final report.

- Blocked on the push: GitHub push protection (GH013) rejects an update of `claude/build-v0.1` (the remote has it at `64fdec6`, 2026-11-30; 201 commits are not pushed) because the first of them, `6911385`, holds the Stripe documentation example key in a test fixture. The owner has to choose between allowing it through GitHub's prompt or approving a rewrite of the unpushed commits (see HV-121). Merging to the default branch and making the repository public both need the owner's GitHub access.

## Progress

- 2026-12-03 blocked-external: push rejected (GH013), awaiting the owner
