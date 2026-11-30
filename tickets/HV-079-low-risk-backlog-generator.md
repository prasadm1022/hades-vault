---
id: HV-079
title: Low-risk backlog generator
phase: P3
epic: learning
area: packages/learning
status: done
priority: p2
depends_on:
  - HV-050
---

## Goal

Generate low-risk tickets on the user's own repos (lint fixes, tests, dependency bumps) to build the run volume learning needs.

## Acceptance criteria

- [x] Only read and draft-PR classes
- [x] Volume cap per week

## Progress

- 2026-11-30 in-progress

## Notes

- Code: `packages/learning/src/backlog.ts`; tests: `test/backlog.test.ts` (8).
- A draft carries only `read`, `write-local` and `write-external` (a draft pull request) and says in its text and acceptance criteria that nothing is merged, published or deployed. Findings from the scanner port are untrusted: the target must match a plain charset, the detail line is screened and left out of the ticket if it fails (dropped entirely if it holds a secret), and an unknown kind is dropped.
- The weekly cap (default 10 per ISO week, all repositories together) is taken round-robin across repositories; findings past it are deferred, not recorded, so they return next week. The same finding is not drafted again for 28 days. Only the repositories in the allowlist are scanned.
- Not done: the `RepoScanner` is a port; a real one (running a linter, reading a coverage report, listing outdated packages) belongs to the adapters or the CLI. Drafts are returned to the caller, which submits them as goals from source `internal`; this package does not call org.
- 2026-11-30 done: backlog generator, caps, draft-PR classes only, 8 tests
