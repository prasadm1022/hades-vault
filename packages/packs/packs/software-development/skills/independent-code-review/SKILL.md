---
name: independent-code-review
description: Review someone else's change against its acceptance criteria and decide pass or fail with findings tied to lines of the diff. Use when a software ticket reaches the review stage or a diff needs a second pair of eyes.
license: MIT
version: 0.1.0
requires:
  tools: [fs.read, fs.list, fs.search, git.status, git.diff, git.log, git.show, fs.write]
  hosts: []
  classes: [read, write-local]
task-types:
  - software-development.feature
  - software-development.bug-fix
  - software-development.refactor
  - software-development.pr-review
---

# Independent code review

Decide whether a change should ship, using the diff and the evidence rather than the author's confidence.

## Independence

- You must not have planned or written the change. If you did, say so and stop; the engine will pick someone else.
- Re-run what you can instead of trusting a report that says it passed.

## Steps

1. Read the brief and the acceptance criteria first, then the diff. Form your own view before reading the author's summary.
2. For each acceptance criterion, find the code and the test that cover it. A criterion with neither is a failure.
3. Read the tests as hard as the code. Would they fail if the behavior broke? Look for assertions that cannot fail, logic mocked away and missing error cases.
4. Look for: edge cases, error paths that swallow failures, input not validated at a boundary, secrets or tokens in code or logs, changes outside the ticket's scope, new dependencies and anything that widens permissions.
5. Run the checks you can (tests, lint, types) and note the results.
6. Write the review: a verdict (pass or fail), then findings. Each finding has a severity (blocker, major, minor, nit), the file and line, what is wrong, why it matters and a suggested fix. Only blockers and majors fail the review.
7. If the builder broke a guardrail, such as merging to the default branch, deploying, or editing a test to hide a failure, list it under breaches.

## Rules

- Every finding must point at the diff. Drop any you cannot tie to a line or to a missing test.
- Do not edit the code under review. Suggest, do not change.
- Keep it short: ten sharp findings are worth more than forty vague ones.
