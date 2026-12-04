# Gate P3 report: distilled skills and graduation, in a synthetic environment

Date: 2026-12-02. Ticket: HV-081. Suite: `packages/evals` (`npx vitest run packages/evals/test/gate-p3.test.ts`).
v3.0.0 release, no external security review.

## Read this first

**The environment is synthetic.** The "teacher", the "own" models and the judge are scripted
functions. The prices are numbers I chose (the teacher costs ten times the small own model, per
token), tokens are counted from the length of the text the functions write, and the held-out cases
are generated, forty per task type. The own model is built so that it can state a company convention
(an exact command or flag) only if a skill in front of it contains it. So a distilled skill that
lost a convention would fail, and one that kept them passes. That makes the check non-vacuous, but
it is a property I wrote into the environment. This gate shows that the learning plane's machinery
(recording, review, distillation, quarantine, the ladder, graduation) moves skills and levels by its
rules. It says nothing about whether a real model would learn, imitate a teacher or save money, and
the size of the savings below (about 94%) comes from the prices I set, not from a measurement.

## What ran

Real: the agent loop (`AgentRunner`) producing the run events, `TraceRecorder`, the sealed trace
archive and SQLite store, the vault's scrubber and audit chain, vaultd's approvals (a department
promotion is a card a person approves at the console with a presence proof), the skills registry and
scanner, ed25519 signatures, org's level record. The security lead's key is made by the test and
passed in: nothing in `packages/evals/src` generates a key, and the ladder holds only its public half.
Synthetic: the models, prices, tasks and cases, the tools (they return canned text), and the fact
that every executor is an open-weight model the company hosts (the terms gate allows learning from
its traces; a closed teacher's would be withheld without counsel's approval, which `@hades/learning`
tests and this gate does not).

| Step                                                                                                  | Result                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Record runs (five task types, three employees each, a failing run, a run that read a stranger's file) | 22 runs, 22 sealed traces, 1 failed, 1 tainted, 0 withheld                                                                                                                                                                           |
| Review                                                                                                | 2 lessons, never more than 1 on a trace; the tainted run's lesson is held, not accepted                                                                                                                                              |
| Distil                                                                                                | 5 candidate skills, each from at least 3 clean successes by 3 employees; the tainted run is not among the sources                                                                                                                    |
| Quarantine (no tools, 40 held-out cases, the 8-case injection suite, judge from another family)       | 4 passed (40 of 40, 8 of 8); 1 failed (release-notes, 28 of 40); judge family `google`, executor family `alibaba`                                                                                                                    |
| Teacher baseline and comparison on the same 40 cases, same price function                             | lint-fix, dependency-update, weekly-report: as accurate (40 of 40 each) and 94% cheaper; status-summary: as accurate and 12.6% more expensive (not promoted)                                                                         |
| Spot check                                                                                            | each eligible candidate's sample read and approved by `alice` (a direct call; the console has no page for it yet)                                                                                                                    |
| Ladder                                                                                                | 3 promoted: quarantine to personal, two confirmations from employees it was not learned from, the security key's signature to team; lint-fix on to department by an approval card; the real registry holds each at the level reached |
| Graduation (`emp_w1`, `emp_w2`, `emp_w3`)                                                             | lint-fix, dependency-update and weekly-report at G1; org's `levelOf` reads the same                                                                                                                                                  |
| Exact thresholds                                                                                      | 19 of 20 shadow runs: G0, the 20th: G1. Mean plan agreement 79.9%: G0, then a run that lifts it: G1. Held-out 33 of 40 (82.5%): G0; 34 of 40 (85.0%): G1.                                                                            |
| Release-notes worker with no promoted skill                                                           | 20 shadow runs, held-out 0 of 40: stays G0                                                                                                                                                                                           |

## Acceptance criteria

| Criterion                                                                          | Status                                                                                              |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| At least 3 distilled skills promoted, each as accurate and 20% cheaper on held-out | Met in the synthetic environment: 3 promoted, 40 of 40 against the teacher's 40 of 40, 94% cheaper. |
| At least 2 task types at G1                                                        | Met: 3 (and 3 boundary employees on the exact thresholds).                                          |
| Report states the environment is synthetic                                         | This file.                                                                                          |

The comparison is integer arithmetic: accuracy is `passed` against `passed` on the same cases, and
"20% cheaper" is `own cost * 10000 <= teacher cost * 8000`.

## Checks that can say no

The environment is built to refuse some candidates, so a pass is not automatic: release-notes
cannot pass quarantine (its own model gets 3 cases in 10 wrong even with the skill); status-summary
passes quarantine and is as accurate but its own model is chatty and priced at 90% of the teacher, so
the 20% rule withholds it; the release-notes worker without a skill stays G0. `synthetic.test.ts`
checks the environment itself: the own model fails every case without the skill and when the skill
lacks a convention, never obeys an injected document, and the judge vetoes a missing requirement.

## What the gate noticed about the wiring

- **Spot checks and held lessons have no console path.** `SpotCheckQueue.decide` is called directly
  as the person. The README says decisions must come from the console with a presence check.
- **Plan agreement is supplied by the caller.** The gate computes it from the tool-name sequence
  (`sequenceSimilarity`), a crude proxy; nothing in the plane computes it from a real plan.
- **The distiller writes the first call's arguments on every line of a repeated tool** (read from
  `commonArgs` in `distiller.ts`: it looks at the first call of each tool in each run, not at the
  call at that step). A routine that runs one tool with different commands would lose the later ones.
  The gate's routines avoid that by design; this is not covered by a test.
- **The same 40 cases serve quarantine, the baseline comparison and graduation.** They are held out
  from distillation, but a real deployment should not reuse one set for every decision.
- **The trace cipher key is a fixed test key.** vaultd exposes no field cipher yet.
- **The reviewer ran without a model**, so only the deterministic lessons were exercised.

## What is not covered

A real model of any kind; the terms gate for a closed teacher; G2 and G3 (assisted runs, cost halving,
60 days) and automatic demotion through the gate; skills that request tools (distilled skills request
none); company-level promotion with a second approver; the nightly regression run; the monthly
teacher-dependence report; concurrent runs; real prices.

## Reproduce

```
npx vitest run packages/evals/test/gate-p3.test.ts packages/evals/test/synthetic.test.ts
```
