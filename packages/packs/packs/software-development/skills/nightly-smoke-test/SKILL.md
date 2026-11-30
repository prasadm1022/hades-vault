---
name: nightly-smoke-test
description: Prove the product still builds, starts and does its main jobs from a clean checkout, and report what changed since the last run. Use for the scheduled end-to-end smoke test of a repository.
license: MIT
version: 0.1.0
requires:
  tools: [fs.read, fs.list, fs.search, exec.run, fs.write]
  hosts: []
  classes: [read, write-local]
task-types:
  - software-development.smoke-test
---

# Nightly end-to-end smoke test

The smoke test answers one question: does the product still work end to end, right now.

## Steps

1. Read the smoke plan in the repository: a short list of user journeys, each with a command and an expected result. If there is none, draft one with three to five journeys and mark it as a draft for the CEO to confirm.
2. Build from a clean checkout of the default branch, with no cached build output and a fresh install from the lockfile.
3. Run each journey in a fresh workspace. Record the command, the exit code, the wall time and the key lines of output.
4. Compare with the previous run in the `smoke/` folder: new failures, fixed failures and steps that became more than 50% slower.
5. For each new failure, collect the smallest reproduction and the range of commits since the last passing run.
6. Classify each failure as regression, flaky (passes when repeated), environment or test bug, and say what evidence supports the class.
7. Write `smoke/<date>.md` with the table, the classes and the next step for each failure. Report it as `test-run` evidence.

## Rules

- Read-only on source: you build and run, you never edit code or tests.
- You run when the CEO's schedule says so. Never start extra runs on your own and never leave anything running afterwards.
- No real credentials, no production endpoints and no paid services. Journeys use local fakes and fixtures.
- A smoke run that could not run is a failure, not a pass. Say why it could not run.
