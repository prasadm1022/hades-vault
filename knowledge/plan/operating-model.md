# Operating model

This page says how the company is meant to work: who decides what, how a goal travels from your first sentence to your sign-off, and what always stays with you. The code is `@hades/org` (the company) on top of `@hades/vaultd` (the approvals it relies on). Status labels are as of 2026-12-01 and come from the tickets; `tickets/INDEX.md` is live. **implemented** means the tickets are `done` and tested on scripted models. It does not mean the company works well with a real model, which nothing here has shown.

## The path of one goal

You are the CEO. Every goal follows one path, and only you can approve the actions that cannot be undone.

1. **Intake.** A goal arrives from the console or the `hades goal` command, or from a coding agent (Claude Code, Codex, Qoder) through the intake MCP server. Every goal starts as a **draft**. A goal from a coding agent is tainted and stays a draft, because a session that read hostile content could otherwise pretend to be you ([ADR 0007](../adr/0007-coding-agent-goals-are-drafts.md)). A goal typed with no terminal is also tainted.
2. **Charter.** The core proposes a charter: title, objectives, success criteria and constraints. With no model, or a bad answer, it uses a deterministic template. Priority, deadline and budget come only from your overrides, never from model text. **Only you confirm a charter**, in the approval console with a presence check, on a card the vault restates from stored data.
3. **Routing.** Keyword rules per department, with every match recorded as a reason. A model may break a tie or pick when nothing matched. A goal nothing matches goes to the Executive Office with a card for you.
4. **Tickets.** The charter is split into tickets per objective and department, with acceptance criteria and a task type `<department>.<task>`. A ticket that crosses departments carries a contract: provider, consumer and deliverable.
5. **Staffing.** The department head reuses an idle team that covers the roles, or asks HR to hire. New employees start on probation at the teacher tier and level G0 for every task type. Their hands are the role's grants intersected with the department ceiling.
6. **The team loop.** Every team runs **brief, plan, build, verify, review, deliver, retro**. A stage advances only with the evidence it requires, which the engine records from the run's report. At most three fix rounds; the fourth failure escalates to you. The builder never reviews their own work. State is saved after every step, so a crash resumes at the same stage.
7. **Vetoes.** Security, QA & Audit and Legal & Compliance can block a ticket. Only you can override, through a card that names who vetoed and why.
8. **Sign-off.** A charter completes only when you approve a card built from stored evidence. Retro lessons are queued for the learning plane.

```mermaid
flowchart LR
  goal["Goal: draft"] --> charter["Charter"]
  charter -- "you confirm" --> tickets["Tickets"]
  tickets --> route["Route to lead department"]
  route --> staff["Reuse a team or HR hires"]
  staff --> loop["Brief, plan, build, verify, review, deliver, retro"]
  loop --> veto{"Veto?"}
  veto -- "no" --> signoff["Sign-off card"]
  veto -- "yes" --> you["Your override or rework"]
  signoff -- "you approve" --> done["Signed off"]
```

The [data flow](../architecture/data-flow.md) page shows the same path with the processes and ports in between.

## What the core decides alone, and what comes to you

| The core decides alone                                                                       | Always comes to you as an approval card                                                      |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Routing goals to departments and cross-department contracts                                  | Any money movement: payments, purchases, invoices, ad spend, paid sends. Finance only drafts |
| Breaking work into tickets, assignment, retries (at most 3 fix rounds)                       | Live trading orders and limit changes (nothing here routes a live order)                     |
| Reusing or forming teams; retiring weak employees on HR's advice                             | Creating, rotating or widening credentials, keys and permissions                             |
| Moving budget between departments, within 20% per move and 20% net per department per month  | Creating or resizing cloud resources or paid accounts                                        |
| Choosing between teacher, specialist and the employee's own model                            | Production deploys, deletions, active security scans, publishing and bulk sends              |
| Promoting skills that passed evaluation, signed by the security lead's key, never an agent's | New departments, budget increases, overriding a Security, Legal or Audit veto                |

The right-hand column is [invariant 4](../policies/security-invariants.md): money, trading, credentials, cloud resources, publishing and irreversible actions always need a human-approved card. Never auto-approved, and every card **expires to deny**. Nothing in `@hades/org` decides anything for you: each approval is a card org builds from stored data, binds with `hashArgs`, and re-checks when it applies your answer. A decision made by the org, by nobody, or by whoever asked is not a human decision and is refused.

Conflicts between goals resolve by charter priority, then deadline. Ties come to you: an equal priority and deadline is never broken by id or time. A waiting charter ages up one priority step a week so it cannot starve. Retiring an employee follows a rule: after two failed reviews or any guardrail breach, and the role is backfilled.

## Budgets

Each department has a monthly envelope. Spend is checked before a run starts, and a stage that cannot be paid for waits. The core may move budget within 20% per move and 20% net per department per month; everything else, and every increase, is a card. Money is a decimal string of integer minor units, never a float. Provider-side spend is not capped by this project, so set spend limits with each model provider too.

## Your approval load

The plan's target is about 25 cards a week with a daily digest, and cards that expire to deny so that inaction is never consent. Cards live 24 hours by default. vaultd's digest lists what is pending and expiring and reports the week's card count against the target of 25, flagging when it is over. It measures; it does not cap, and nothing technical stops a tired person approving a bad card (threat T10 in the [threat model](../security/threat-model.md)). Money is never auto-approved. The survey also proposed tracking rejection rates; no code does that yet.

## The kill switch

`hades kill` engages a kill switch in vaultd that revokes every token and refuses new ones. It needs no proof. Resetting it needs your passphrase at a terminal. See the [incident runbook](../runbooks/incident-kill-switch.md).

## What is built

| Part                                                          | Status                                                                              |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Goal intake, charters, routing, decomposition, HR, SOP engine | **implemented** (HV-049, HV-050, HV-051, HV-052, HV-053)                            |
| Budgets, conflicts, vetoes, sign-off, run tokens              | **implemented** (HV-054, HV-055, HV-057, HV-058, HV-056)                            |
| Approval cards and receipts, kill switch                      | **implemented** (HV-020, HV-022)                                                    |
| Approval console                                              | **partial** (HV-062): no pages for the audit log, traces, skills or taint clearing  |
| `hades` command and offline demo                              | **partial** (HV-061 done, HV-063 partial): the demo does not show a distilled skill |
| Gate P2: goals to sign-off and injection cases                | **planned** (HV-068, not run)                                                       |

Known gaps in the company, from the package README: routing is keyword rules rather than a trained classifier and will misroute goals phrased unlike the rules; nothing schedules the aging and card lifetimes yet (the CLI has to call `step`); conflict ordering is advisory, because no other part consults it; and the org store is plaintext JSON in its own SQLite file.

## Honest expectations

Narrow, repeated work is expected to graduate to the employee's own model. Novel and complex work will keep needing the teacher, and the cost of that is permanent. The [learning](learning.md) page has the thresholds. The core runs the company inside limits you sign; it is a tool for delegating work you can check, not a replacement for your judgement on the things that cannot be undone.
