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
- Left to others: the CLI must construct a runner per employee with `plan` and the terms gate (`TermsTable.canRecord`), and should check `automationAllowed` first. No bridge exposes gateway tools to the CLI, and teacher CLIs make their own network calls outside vaultd's egress. See the package README.

## Progress

- 2026-11-30 in-progress
- 2026-11-30 done: teacher adapters: TeacherRunner, process-group cleanup, injected terms gate; Claude profile verified against the real CLI, Codex and Qoder unverified; 82 tests
