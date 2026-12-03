---
id: HV-123
title: Put the work on the public default branch
phase: REL
epic: release
area: root
status: blocked-external
priority: p0
depends_on:
  - HV-122
---

## Goal

Merge the build branch to the default branch and set the repository up for its first public release. The repository was already public when this work started (the GitHub API said so on 2026-12-03: not private, MIT licence, `main` at `6d88233` holding the earlier project and its tag `v2.0.0`). There is no visibility switch. What changes is what visitors see when `main` moves, and every commit that is pushed is public at once.

## Acceptance criteria

- [x] Repository visibility is public (it already was; checked on 2026-12-03)
- [ ] Default branch holds the new code
- [ ] Private vulnerability reporting, secret scanning with push protection and default-branch protection are on (`SECURITY.md` depends on the first)

## Notes

Needs the push to go through first, then the owner's GitHub access for the repository settings.

- Blocked on the push: GitHub push protection (GH013) rejects an update of `claude/build-v0.1` (the remote has it at `64fdec6`, 2026-11-30; more than 200 commits are not pushed) because the first of them, `6911385`, holds the Stripe documentation example key in a test fixture. The owner has to choose between allowing it through GitHub's prompt or approving a rewrite of the unpushed commits (see HV-121).
- The earlier project's `v2.0.0` release is untouched. A pre-release never takes GitHub's Latest badge, so that release stays the Latest one until the owner decides what to do with it.

## Progress

- 2026-12-03 blocked-external: push rejected (GH013), awaiting the owner
- 2026-12-03 corrected: the repository was already public, so the ticket now covers the default branch and the settings
