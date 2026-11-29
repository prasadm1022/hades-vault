---
id: HV-073
title: Quarantine evaluation
phase: P3
epic: learning
area: packages/learning
status: todo
priority: p0
depends_on:
  - HV-072
  - HV-045
  - HV-041
gate: P3
---

## Goal

Test candidates with no tools and no network on held-out cases, score them with a judge from a different model family, queue a human spot-check and run the injection suite.

## Acceptance criteria

- [ ] Judge model family differs from the executor's (enforced)
- [ ] A candidate that fails the injection suite is rejected
- [ ] Human spot-check queue exists
