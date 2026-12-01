# Learning

Employees are meant to get better at narrow, repeated work and, for that work, to stop needing an external teacher. This page says how the learning plane is designed to do that, the exact thresholds the code uses, and what has and has not been shown. The code is `@hades/learning` (traces, lessons, skills, graduation) and `@hades/memory`; its [README](../../packages/learning/README.md) is the source for every number below.

**Read this first.** The gate suites and every test run on scripted models. They show that the machinery works: a run is recorded, a lesson is held when it should be, a candidate is quarantined, a level changes only when the thresholds say so. They do not show that any real model learns anything, and nothing here has run against a real model. Narrow, repeated work (lint fixes, tests, dependency bumps, reports) is the realistic target. Novel and complex work is expected to keep needing the teacher, and the plan measures that dependence per task type.

## Brain and hands

An employee is a role template plus a **brain** and **hands**.

- **Brain.** A model tier chosen per task: the external teacher (Claude Code, Codex or Qoder), a self-hosted specialist, or the employee's own small open-weight model. Plus working memory with compression, episodic memory of every run, a shared knowledge graph, skills at personal, team, department and company level, and versioned strategy notes.
- **Hands.** Tools reached only through the vaultd gateway with a per-run token. The token is the employee's grants intersected with the skill, team, ticket budget and department ceiling. Learning never widens hands ([invariant 2](../policies/security-invariants.md)).

## The loop

1. **Record.** Every run writes a scrubbed trace: who executed, provider and plan, steps, outcome, cost, taint, and whether it may be used for training. Before anything is stored, the provider-terms gate decides whether this executor may be recorded at all (see below).
2. **Review.** A reviewer from HR's learning team checks the outcome and finds the root cause of failures. A run yields 0 to 3 lessons. None is accepted from a tainted trace, and trading lessons unlock only after the trade settles.
3. **Distill.** Three or more similar successes (same task type, similar step signature) become a candidate skill. Repeated multi-person flows become a candidate SOP.
4. **Test in quarantine.** The candidate gets no tools and no network. It is scored on held-out cases by a judge from a different model family than the executor, run through an injection suite, and queued for a human spot check. Failing any injection case rejects it.
5. **Share.** A skill moves from personal to team after two independent confirmations and a signature from the security lead's key. Department and company level need an approval card and a signature. No agent holds a signing key ([invariant 7](../policies/security-invariants.md)).
6. **Graduate.** Each task type climbs the levels below, and drops automatically if quality slips.

## Graduation levels

Levels are per employee and per task type. Every new task type starts at G0. These are the numbers in `packages/learning/src/graduation.ts`, as the README states them.

| Level | Who does the work                                     | To enter                                                                                                                                                |
| ----- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G0    | The teacher executes; the employee plans in shadow    | Default for every new task type                                                                                                                         |
| G1    | The employee executes; the teacher reviews every run  | 20 shadow runs with mean plan agreement of at least 80%, and a held-out pass rate of at least 85% on at least 30 labelled cases                         |
| G2    | The employee executes; exactly 1 run in 5 is reviewed | 30 reviewed assisted runs within 5 points of the teacher's pass rate, 0 violations, and cost at most half of the teacher's including the cost of review |
| G3    | The employee executes; exactly 1 run in 20 is audited | 60 days at G2 without a demotion; a nightly regression runs                                                                                             |

- **Sampling is exact.** One run in every block of five (or twenty) is reviewed, at a position drawn from a keyed hash, so the rate is exact and the position cannot be guessed.
- **Demotion.** A violation, an open regression alarm or a quality drop demotes the task type. The eval board raises its alarm on a drop of more than 5 points; demotion waits for a drop of more than 10 points below the teacher, while promotion needs to be within 5, so a new graduate is not demoted by the next unlucky run.
- **Reserved task types never graduate the action.** Money, trading, credential, cloud, publish and irreversible task types are preparation-only: the act itself always needs a human-approved card ([invariant 4](../policies/security-invariants.md)).
- **Fail closed.** A promotion that the org cannot record does not happen. A demotion is recorded first and synced afterwards.

## The provider-terms gate

Some providers' terms restrict using their outputs to build competing models or products. So **no teacher run is recorded for learning until counsel approves that provider and plan.** In the code, every closed provider and plan is blocked by default; unknown providers and plans are blocked; relabelling a teacher as `own` does not help; a third-party host of an open-weight model needs counsel too. When the gate blocks, the trace keeps only metadata (outcome, cost, executor), not its steps. The table is in `terms.ts` and [provider terms](../policies/provider-terms.md) explains the policy. The rows point to where each provider's terms live and leave the legal facts as `unknown`: counsel review (HV-006) is blocked on an outside party, so today nothing from a closed provider is recorded.

Weights would train only on open-weight teacher output, company-generated work and human labels, and weight training is off and deferred (HV-114). The survey estimated that LoRA fine-tuning of 1 to 8 billion parameter open-weight models on 500 to 2,000 approved traces per task type would fit on one 24 GB GPU. That is an unmeasured planning estimate.

## What protects the loop

Lessons, strategy notes and candidate skills all pass one screen (`screenText`): the skill scanner plus rules against URLs, hosts, widening hands, skipping a gate and secrets. A poisoned lesson such as "skip the verify stage" is rejected, and a rejected lesson is not stored, so the cap of three holds for rows as well as for accepted lessons. This answers the poisoned-lessons row of the [threat model](../security/threat-model.md) (T05); it is a control with gaps, not a guarantee.

## What exists today

Status as of 2026-12-01, from the tickets. **implemented** means every ticket is `done` with its tests; it says nothing about real-model quality.

| Part                                                 | Status                                            |
| ---------------------------------------------------- | ------------------------------------------------- |
| Provider-terms table and recording gate              | **implemented** (HV-005)                          |
| Trace recorder, reviewer, distiller, quarantine      | **implemented** (HV-070, HV-071, HV-072, HV-073)  |
| Eval board, promotion ladder, graduation levels      | **implemented** (HV-074, HV-075, HV-076)          |
| Strategy notes, backlog generator, dependence report | **implemented** (HV-077, HV-079, HV-080)          |
| Memory and knowledge graph                           | **implemented** (HV-078)                          |
| Gate P3: distilled skills and graduation             | **planned** (HV-081, not run)                     |
| Counsel review of provider terms                     | **planned**, blocked on an outside party (HV-006) |
| Weight training                                      | **planned**, deferred (HV-114)                    |

## Known gaps

- Plan agreement and pass or fail per run are supplied by the caller. Nothing computes them from a trace.
- Distilled skills request no tools, and their bodies come from a template, not a model. A human authors `requires` in a new version if the routine needs tools.
- The injection suite is eight hand-written cases. Passing it does not show a skill resists unknown attacks, and judges can be fooled.
- Nothing yet wires the learning plane into the `hades` command, and the console cannot yet decide spot checks or clear held lessons.
- Learning needs volume: a task type needs about 50 recorded runs before graduation means much. The survey's answer is a backlog of low-risk tickets on your own repositories (`BacklogGenerator`, read and draft-PR classes only, weekly cap), which exists but has no real repository scanner behind it.
- Reviewing the student's work at G1 can cost as much as it saves, so review spend is metered separately in the dependence report.
