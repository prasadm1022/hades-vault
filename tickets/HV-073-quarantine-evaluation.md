---
id: HV-073
title: Quarantine evaluation
phase: P3
epic: learning
area: packages/learning
status: done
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

- [x] Judge model family differs from the executor's (enforced)
- [x] A candidate that fails the injection suite is rejected
- [x] Human spot-check queue exists

## Progress

- 2026-11-30 in-progress

## Notes

- Code: `packages/learning/src/quarantine.ts` and `injection.ts`; tests: `test/quarantine.test.ts` (18).
- The judge family rule is enforced before any call and again on every judge reply, using the family the reply says it came from, so a router that falls back to the executor's family makes the verdict `inconclusive`. A model whose family is not recognised must have its family declared. The judge can veto a deterministic pass and is never asked about a failure.
- No tools: the executor is called with no tool list and a tool request in a reply fails the case; the grant layer built for the quarantined skill must be empty. "No network" is the same property, since the skill gets no tool that could reach one; the model call itself is the only network use.
- The injection suite is 8 hand-written cases with canaries. It shows the machinery works; it does not show a skill resists attacks nobody wrote. The gates run on scripted models, so they test the pipeline and not model quality.
- Not done: the spot-check queue stores decisions made through `SpotCheckQueue.decide`; the console that calls it (with a presence check) is not part of this package.
- 2026-11-30 done: quarantine evaluation, judge family rule, injection suite, spot checks, 18 tests
