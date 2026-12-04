# @hades/org

The company: departments, employees and teams, goal intake and charters, routing, ticket
decomposition, HR, the SOP engine, budgets, conflicts, vetoes and sign-off. It decides who does
what and under which limits; it never executes a tool, holds a secret, or approves anything for the
user. Everything outside the package is a port from `@hades/schemas` (approvals, tokens, the agent
runner, audit, clock, ids, an optional model), so the package imports no other implementation.

Status: first public release (v3.0.0), no external security review. Do not describe it as production-ready.

## Public API

Import only from `@hades/org`.

```ts
import { createOrg, MemoryOrgStore, SqliteOrgStore, RoleRegistry, SopRegistry } from "@hades/org";

const org = createOrg(
  { store: new SqliteOrgStore(path), clock, ids, approvals, audit, tokens, runner, model, lessons },
  { roles, definitions, available },
);

const goal = await org.intake.submitGoal({ text, source: "console" }); // a draft
const charter = await org.intake.proposeCharter(goal.id); // model text or a template
const card = await org.intake.requestConfirmation(charter.id); // the user decides in the console
await org.applyDecision(card.id); // routes any org card to its handler
```

| Part                | What it does                                                                                       |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| `createOrg`         | Wires every part over one store and one set of ports. Returns the parts below plus `applyDecision` |
| `org.intake`        | `GoalIntake`: goals, charters, the confirmation card, activation, cancelling                       |
| `org.hr`            | `HumanResources`: `formTeam`, `hire`, reviews, retirement, `releaseTeam`, `levelOf`                |
| `org.sop`           | `SopEngine`: `start`, `step`, `run`, `startable`, `resolveEscalation`                              |
| `org.budgets`       | `BudgetManager`: envelopes, `checkSpend`, `recordSpend`, `moveBudget`, `requestIncrease`           |
| `org.conflicts`     | `ConflictResolver`: ordering, aging, tie cards                                                     |
| `org.vetoes`        | `VetoDesk`: `raise`, `withdraw`, `requestOverride`, `assertNotVetoed`                              |
| `org.signoff`       | `SignOff`: `request`, `applyDecision`, `verify`                                                    |
| `org.cards`         | `OrgCards`: the one place org turns stored state into an approval card and applies the answer      |
| `org.roles`         | `RoleRegistry`: role templates; packs register theirs                                              |
| `org.definitions`   | `SopRegistry` of `SopDefinition`s that packs provide for their departments                         |
| Stores              | `MemoryOrgStore`, `SqliteOrgStore` (`OrgStore`, 11 collections, transactions)                      |
| Data and pure parts | `DEPARTMENTS`, `BUILTIN_ROLES`, `routeGoal`, `planTickets`, `buildTokenRequest`, `intersectGrants` |

`org.applyDecision(cardId)` accepts only cards org itself created. It dispatches by purpose
(`charter-confirm`, `signoff`, `veto-override`, `budget-move`, `budget-increase`, `conflict-tie`,
`escalation`) and throws an `OrgError` with a stable `code` for anything else, a card that was
already applied, or one whose stored state changed after the user saw it.

## How work flows

1. **Intake.** Goals arrive from the console, a coding agent or an API. Every goal starts as a
   draft. Anything from a coding agent is tainted and stays a draft: it cannot become active
   without the user confirming a `charter` card in the console, with a presence check.
2. **Charter.** `proposeCharter` asks the model for title, objectives, criteria and constraints,
   or falls back to a deterministic template when there is no model or it answers badly. Priority,
   deadline and budget come only from the user's overrides, never from model text.
3. **Routing.** Keyword rules per department, with every match recorded as a reason. A model may
   break a tie or pick when nothing matched, and its suggestion adds one point. A goal nothing
   matches goes to the Executive Office with a card for the user.
4. **Decomposition.** Tickets per objective and department, acyclic by construction, each with
   acceptance criteria and a task type `<department>.<task>`. A ticket that crosses departments
   carries a contract: provider, consumer and deliverable.
5. **HR.** A department head reuses an idle team that covers the roles or asks HR to hire. New
   employees start on probation at tier `teacher`, level G0 for every task type. Hands are the
   role's grants intersected with the department ceiling. Two failed reviews or any guardrail
   breach retire an employee, and the role is backfilled.
6. **SOP loop.** brief, plan, build, verify, review, deliver, retro. A stage advances only with its
   required evidence, recorded by the engine from the run's report. At most three fix rounds; the
   fourth failure escalates to the user. State is persisted after every step, so a crash resumes at
   the same stage. The builder never reviews their own work.
7. **Budget.** Monthly envelopes per department. The core may move budget within 20% per move and
   20% net per department per month; everything else, and every increase, is a card. Spend is
   checked before a run starts, and a stage that cannot be paid for waits.
8. **Vetoes.** Security, Legal & Compliance and QA & Audit can block a ticket. Only the user can
   override, through a card that names who vetoed and why.
9. **Sign-off.** A charter completes only when the user approves a card built from stored evidence.
   Retro lessons are queued to a `LessonSink` for the learning plane.

## Security properties, and where they are tested

| Property                                                                                      | Tests                                      |
| --------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Coding-agent goals are drafts; activation needs an applied console card                       | `intake.test.ts`                           |
| Card facts come from stored data, never goal or agent text; text is flattened and quoted      | `intake.test.ts`, `signoff.test.ts`        |
| A decision by the org, by nobody or by the requester is not a human decision                  | every card type's test file                |
| A card is bound to `hashArgs(tool, args)` of stored state and applies once                    | `intake`, `budget`, `veto`, `signoff`      |
| Permissions only narrow: layers are intersected, a skill cannot add, learning is not input    | `tokens.test.ts`, `hr.test.ts`             |
| A tainted run loses every reserved class in every layer; taint is passed through, not cleared | `tokens.test.ts`, `sop-resilience.test.ts` |
| Budget moves never exceed 20% per move or 20% net per month (property tests)                  | `budget.test.ts`                           |
| A vetoed ticket never reaches `deliver`; only a user card lifts a veto                        | `veto.test.ts`, `sop-resilience.test.ts`   |
| Nothing reaches `signed-off` except through an approved, matching sign-off card               | `signoff.test.ts`                          |
| Every store passes one contract suite; migrations are idempotent; writes are transactional    | `store.contract.test.ts`                   |

## What is real and what is simulated

Real: the stores (`node:sqlite` and in-memory, one contract suite), the departments as data, the
role registry, intake, routing, decomposition, HR, the SOP engine (crash resume, concurrent
writers, stale-step protection), budgets with bigint money, conflict ordering, vetoes, sign-off,
and the card handling that ties each decision to stored state.

Simulated or not exercised here:

- Every test runs the SOP loop with a scripted `AgentRunnerPort`, a fake approval port that a test
  "decides" like the console would, a fake token issuer and a fake audit log. These test the
  machinery, not model quality or the real vaultd.
- Charter drafting and routing assistance use a scripted `ModelPort`; with a real model the text
  quality is unmeasured. The deterministic fallbacks are what the tests cover most.
- The built-in role templates are a small set so the loop runs end to end. Rich templates, skills
  and department-specific SOP definitions come from `@hades/packs`.
- Only wave-1 departments (week 14) are available by default; later departments exist as data and
  their rosters need templates from packs before HR can staff them.

## Decisions

- **Org decides nothing for the user.** Every approval is a card org creates from stored data, hashes
  with `hashArgs`, and re-checks when it applies the answer. Cards expire to deny. A card org did
  not create, or one that does not match what it asked for, is refused.
- **Org-local state lives in the org store,** not in the shared schemas: ticket contracts, SOP run
  state, vetoes, card links, decisions and graduation levels.
- **Grant intersection errs towards less.** When two grants cannot be combined exactly the pair is
  dropped. vaultd does the authoritative intersection when it mints a token; org sends layers that
  are already narrow so a mistake there still cannot widen past the employee.
- **A pack can only make the loop stricter.** `SopDefinition` has no field for permissions, cannot
  remove a built-in gate and cannot raise the limit of three fix rounds.
- **Agent text is data.** Evidence is recorded by the engine from the stage's parsed report. Free
  text, hostile reasons and evidence refs are flattened to one line, stripped of control and bidi
  characters, clipped and quoted before they reach a card.
- **Money is a decimal string of integer minor units** (USD, scale 6) and bigint arithmetic. No floats.
- **Ties are the user's.** Equal priority and deadline is never broken by id or time; the id only
  fixes a stable order to show. A starvation guard ages a waiting charter up one priority step a week.

## Known gaps

- `SqliteOrgStore` opens its own `node:sqlite` file. It is not part of the vault database and its
  rows are plaintext JSON, so goal text and charters are readable by anyone who can read the file.
  Putting org collections behind the vault's field encryption needs a vault-side change.
- Routing is keyword rules, not a trained classifier. It is explainable and deterministic, and it
  will misroute goals phrased unlike the rules.
- `dueRuns(now, schedules, lastRuns)` (`src/schedule.ts`, `every 6h`, `daily 09:00 UTC`, all UTC, no cron
  library) says which SOP schedules are due and how many slots were missed; a `SopDefinition` may carry
  a `schedule`. It is pure: the CLI's `schedule run-due` keeps the record and opens the tickets.
- Aging and card lifetimes use the injected clock; there is no scheduler. Something has to call
  `step`, `requestTieDecisions` and the like. The CLI owns that.
- Conflict ordering is advisory: no other part consults `ConflictResolver`. The CLI decides which
  charter's tickets to start, using `order()`, `next()` and `requestTieDecisions()`.
- A goal whose best match is a department that has not arrived is not routed to it (the decision's
  reasons say so). Later departments exist as data, but HR cannot staff them until a pack supplies
  their role templates.
- The SOP engine treats an unreadable taint report from an executor as tainted. It cannot tell a
  run that really read nothing from one whose report was lost.

## Running the tests

```
npm run typecheck -- org
npx vitest run packages/org
npx eslint packages/org && npx prettier --check packages/org
```

Tests are deterministic: fake clock, sequential ids, fake ports, scripted runner and model, in-memory
or `:memory:` stores. Property tests use fast-check.
