---
id: HV-120
title: End-to-end offline demo
phase: REL
epic: release
area: packages/evals
status: done
priority: p0
depends_on:
  - HV-063
  - HV-081
---

## Goal

A scripted scenario that exercises intake, charter, team, SOP, approval, trace and candidate skill without any network.

## Acceptance criteria

- [x] Runs in CI
- [x] Output is stable enough to paste in the README

## Notes

The scenario is `hades demo` (`packages/cli`): a console-source goal (intake), charter, team, SOP run, an approval card, a trace, a lesson and a candidate skill in quarantine with its evaluation, offline, in about 1.5 s. `packages/cli/test/demo.test.ts` runs it in CI (`npm test`) and checks that the excerpt in `packages/cli/README.md` is real output (run and card ids aside). The learning part is scripted and synthetic; it promotes nothing.

## Progress

- 2026-12-03 done: end-to-end offline demo in CI, README excerpt checked against the transcript
