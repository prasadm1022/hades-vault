---
id: HV-059
title: Coding-agent teacher adapters
phase: P2
epic: adapters
area: packages/adapters
status: done
priority: p1
depends_on:
  - HV-031
  - HV-005
reuse:
  - mode: reference
    source: claudian
---

## Goal

Run Claude Code, Codex or Qoder headlessly as the teacher: locate the CLI, manage the process, capture output, enforce timeouts.

## Acceptance criteria

- [x] Tested against fake CLI fixtures; no network in tests
- [x] A teacher run is never recorded for learning unless the terms gate allows it
- [x] Process cleanup on abort

## Notes

- Code: `packages/adapters/src/teacher/` (`process.ts`, `locate.ts`, `profiles.ts`, `runner.ts`); tests: `packages/adapters/test/teacher-process.test.ts` and `teacher-runner.test.ts` (82 tests) driving a fake CLI (`test/fixtures/fake-cli.mjs`, installed as `claude`, `codex` and `qodercli`) as real child processes. No network, no model.
- `TeacherRunner` implements `AgentRunnerPort`. The CLI runs with no shell, an argument array, a minimal environment, in an empty private directory, with its own tools off (Claude) and the prompt on stdin. The capability token and parent secrets never reach it (tested on argv, stdin and environment).
- Recording gate: `canRecordForLearning` is injected, not imported from `@hades/learning`. Nothing is recorded without it, when it says no, throws or answers anything but `{ allowed: true }`; the refusal report carries no prompt or output; a run that never produced an answer is not offered to the gate.
- Cleanup: a timeout or abort kills the CLI's whole process group (SIGTERM, then SIGKILL; a SIGTERM-ignoring CLI and a helper holding the pipes are both tested), checked by looking at the pids afterwards.
- Verified against the real thing: the Claude Code profile (flags read from `claude --help`, a recorded real answer as the parser fixture, and one manual end-to-end run against `claude` 2.1.333 that is not part of the suite). NOT verified: the Codex and Qoder profiles, which follow those CLIs' documented headless modes from memory; neither binary was available. Their tests show the machinery against fakes that imitate the assumed output.
- CLI wiring (done in `packages/cli`: `src/teacher.ts`, `hades run <ticket> --teacher <claude-code|codex|qoder> --teacher-plan <api|subscription|enterprise>`, 5 tests in `test/teacher.test.ts` that drive the adapters' fake CLI fixtures as the only thing on PATH, so no real CLI can start): the plan is required, never guessed (it is half of the terms row's key); a row whose terms say automation is not allowed refuses the run before any process starts (exit 5); the runner is built with `canRecordForLearning` set to `TermsTable.canRecord`, so with learning's default table (nothing counsel-approved) every run is reported as "not recorded for learning" and nothing is kept; a counsel-approved row for that provider and plan, in a table passed through `CliContext.terms`, lets a run reach `CliContext.recordTeacherRun`, and an approval for one plan does not cover another.
- Still not done: the CLI has no learning store, so `recordTeacherRun` is a seam with no default (an allowed run is dropped unless the learning plane plugs in); there is no file or command to load counsel approvals into the table; no bridge exposes gateway tools to the teacher CLI, and a teacher CLI's own network calls are outside vaultd's egress and outside the site-terms gate; with `--teacher` the stages that need tools (build, deliver) can only be answered in text.

## Progress

- 2026-11-30 in-progress
- 2026-11-30 done: teacher adapters: TeacherRunner, process-group cleanup, injected terms gate; Claude profile verified against the real CLI, Codex and Qoder unverified; 82 tests
- 2026-12-03 done: CLI wiring: hades run --teacher with the terms gate; recording stays off until counsel approves a row
