# Provider terms

No teacher run is recorded for learning until legal counsel has approved that provider and that plan. This page says why, what the gate does and what it costs.

This page does not summarise any provider's terms. Summaries go stale and are not legal advice. The terms table that the gate reads carries a source URL and an as-of date for every row, and a lawyer decides what each row means.

## Why

Employees start with a teacher: Claude Code, Codex or Qoder do the work while the employee plans in shadow. Those runs are the raw material for learning. Traces become lessons, repeated successes become skills, and optionally the outputs could fine-tune a small model.

Some providers' terms restrict using their outputs to build competing models or products, and some restrict automated use on certain plans. Whether a particular use here is allowed depends on the provider, the plan and the wording at the time, and the answer can change. That is a legal question, so the repository does not guess. It refuses to record a teacher run for learning until counsel has said yes for that provider and plan.

## The rule

- Every closed provider and plan defaults to `counselApproved: false`.
- Open-weight teacher output, company-generated work and human labels are allowed by default. Open-weight model licenses carry their own conditions, which the table also records.
- Model weights are trained only on open-weight teacher output, company-generated work and human labels, and only when weight training is switched on at all (HV-114, deferred).
- A tainted trace is never marked as usable for training.

## The gate

- `ProviderTerms` in `@hades/schemas` holds `provider`, `plan`, `automationAllowed`, `distillationAllowed` (each `yes`, `no` or `unknown`), `counselApproved`, `counselApprovedAt`, `sourceUrl` and `notes`.
- `canRecordForLearning(executor)` takes the executor of a run (kind, provider, plan, model) and returns either "allowed" or the reason it is blocked (HV-005).
- The trace recorder sets `trainingAllowed` and `trainingBlockReason` on every trace from that answer and from the taint of the run (HV-070). The teacher adapters never record a run for learning unless the gate allows it (HV-059).
- When the gate blocks, the run still executes. Audit and cost records are still written, because they are operational. The learning plane must not receive the run's content as training material; HV-070 and HV-072 define the exact behaviour, and the package READMEs say what shipped.

**Status.** **planned** (HV-005, HV-059, HV-070)

## What it costs

With no approvals, closed-provider runs produce no learning material, so employees stay at G0 for the task types a closed teacher serves. The learning loop can still run on open-weight teachers, company-generated work and human labels. If counsel restricts learning further, the fallback in the plan is to learn only from open-weight teachers, or to keep paying the teacher without learning from it.

Whether the project may use a teacher at all, as opposed to learning from it, is a separate question. The table records `automationAllowed` for that.

## Process

1. HV-005 builds the table and the gate in code.
2. HV-006 is the counsel review. A lawyer signs off per provider and plan, the table gets the approval dates, and closed-provider runs stay unrecorded until then. It is blocked on an outside party, and nothing in this repository can substitute for it.
3. Terms change. Each row has an as-of date, and a provider that changes its terms, or a new plan, needs a new review.
4. Anyone who runs hades-vault is responsible for complying with their own providers' terms. The table is a starting point, not a statement about your plan.

**Status of the counsel review.** **planned** (HV-006)

## What not to do

- Do not set `counselApproved` to true without a recorded written sign-off for that provider and plan.
- Do not record a closed-provider run "just for testing". Use the scripted provider.
- Do not train weights on teacher output until the approvals exist and HV-114 is built.

See also [learning](../plan/learning.md) and [open decisions](../plan/open-decisions.md).
