# Knowledge

This folder is the project's memory: what hades-vault is for, why it is built the way it is, what exists, what does not, and how to work on it. It is written so that a person or an agent starting cold can find the truth without reading the code first. **Start here.**

hades-vault is a pre-release, open-source agentic framework built in one autonomous pass. Nothing here has had an external security review, and nothing should be described as production-ready.

## Start with one of these

| You are...                              | Read, in order                                                                                                                                                                                                                    |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New and want the idea                   | [Survey overview](survey/overview.md), [operating model](plan/operating-model.md), [architecture overview](architecture/overview.md), [glossary](glossary.md)                                                                     |
| About to write code                     | [Dev setup](runbooks/dev-setup.md), [working protocol](engineering/agent-protocol.md), [security invariants](policies/security-invariants.md), [ports](architecture/ports.md), then the README of the package you will touch      |
| Reviewing security                      | [Security invariants](policies/security-invariants.md), [trust kernel](architecture/trust-kernel.md), [data flow](architecture/data-flow.md), [threat model](security/threat-model.md), then the vault and vaultd package READMEs |
| Running it                              | [Dev setup](runbooks/dev-setup.md), [recovery key](runbooks/recovery-key.md), [kill switch incident](runbooks/incident-kill-switch.md), the [`hades` command README](../packages/cli/README.md)                                   |
| Deciding what to build or change next   | [Build plan](plan/build-plan.md), [open decisions](plan/open-decisions.md), `tickets/INDEX.md`                                                                                                                                    |
| Adding a department, connector or skill | [Add a department](runbooks/add-a-department.md), [add a connector](runbooks/add-a-connector.md), the `hades-skill-authoring` skill in `.claude/skills/`, the [license and reuse policy](policies/license-and-reuse.md)           |

## What is here

### Survey: where the idea came from

| File                                       | What it says                                                                                                          |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| [overview](survey/overview.md)             | The 94 repositories surveyed, the findings, and how far to trust them                                                 |
| [repo-catalog](survey/repo-catalog.md)     | All 94 repositories with domain, upstream, license and fit                                                            |
| [useful-repos](survey/useful-repos.md)     | The 40 that fed the plan and what each was meant to contribute                                                        |
| [capability-map](survey/capability-map.md) | Each module, its candidate sources, its gap, and what this repository has now                                         |
| [reuse-strategy](survey/reuse-strategy.md) | Copy, adapt, integrate, reimplement or reference; the rules; and the plain statement that this build vendored nothing |

### Plan: what the company is meant to do

| File                                       | What it says                                                                                   |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| [operating-model](plan/operating-model.md) | One goal from charter to sign-off, what the core decides alone and what always comes to you    |
| [departments](plan/departments.md)         | The thirteen departments: teams, ceilings, guardrails, vetoes, waves, mirrored from the code   |
| [learning](plan/learning.md)               | Brain and hands, the learning loop, graduation levels G0 to G3 with their exact thresholds     |
| [build-plan](plan/build-plan.md)           | Phases P0 to P7, their gates, and where the build stands                                       |
| [open-decisions](plan/open-decisions.md)   | Decisions that belong to the owner, questions the build raised, and the risks the plan carries |

### Architecture: how it is put together

| File                                         | What it says                                                                                             |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [overview](architecture/overview.md)         | Two processes, six layers, every package and its status                                                  |
| [trust-kernel](architecture/trust-kernel.md) | How vault and vaultd keep keys from agents: tokens, cards, receipts, taint, egress, the gateway pipeline |
| [data-flow](architecture/data-flow.md)       | Three diagrams: a goal to sign-off, one tool call through the gateway, one learning loop                 |
| [ports](architecture/ports.md)               | Each port in `@hades/schemas`, who implements it and who uses it                                         |

### Decisions, policies and security

| File                                                            | What it says                                                                                                                                                               |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [adr/](adr/README.md)                                           | Eight accepted decisions: TypeScript core, two processes, MIT, `node:sqlite`, receipts in the gateway, paper-only trading, coding-agent goals are drafts, tickets as files |
| [policies/security-invariants](policies/security-invariants.md) | The nine rules no change may break, with where each is enforced                                                                                                            |
| [policies/license-and-reuse](policies/license-and-reuse.md)     | What outside code may enter, how it is recorded, what CI checks                                                                                                            |
| [policies/provider-terms](policies/provider-terms.md)           | Why no teacher run is recorded for learning until counsel approves the provider                                                                                            |
| [security/threat-model](security/threat-model.md)               | 29 threats, each with a control, its tickets and the risk left over; and what is not defended                                                                              |

### Engineering, runbooks and the glossary

| File                                                              | What it says                                                                             |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [engineering/agent-protocol](engineering/agent-protocol.md)       | How several agents share one checkout without breaking each other                        |
| [runbooks/dev-setup](runbooks/dev-setup.md)                       | Node, install, checks, tickets, trying the command, committing                           |
| [runbooks/release](runbooks/release.md)                           | How a release is meant to be made, and the gaps to close first (planned)                 |
| [runbooks/add-a-department](runbooks/add-a-department.md)         | A department is data plus a pack                                                         |
| [runbooks/add-a-connector](runbooks/add-a-connector.md)           | The connector SDK, its rules and its conformance kit                                     |
| [runbooks/incident-kill-switch](runbooks/incident-kill-switch.md) | Stopping every agent at once, and what that does not do                                  |
| [runbooks/recovery-key](runbooks/recovery-key.md)                 | Keeping, testing and losing the recovery key; what is not built                          |
| [reports/gate-p1](reports/gate-p1.md)                             | The first gate suite's result, the leaks it found and closed, and what it does not prove |
| [glossary](glossary.md)                                           | The words this project uses in a narrower sense                                          |

Elsewhere in the repository: [`README.md`](../README.md), [`CONTRIBUTING.md`](../CONTRIBUTING.md), [`SECURITY.md`](../SECURITY.md), [`CODE_OF_CONDUCT.md`](../CODE_OF_CONDUCT.md), [`CHANGELOG.md`](../CHANGELOG.md), [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md), [`CLAUDE.md`](../CLAUDE.md), the `tickets/` folder (the build plan as files, `INDEX.md` generated) and one `README.md` per package, which is the authority on what that package really does.

## How to read the status labels

Many pages mark a capability **implemented**, **partial** or **planned**, as of a date.

- **implemented**: every ticket behind it is `done`, meaning every acceptance criterion is ticked and has a test or a document behind it.
- **partial**: at least one ticket is `done`, `partial` or `in-progress`. Read the ticket and the package README for the gaps.
- **planned**: nothing is built yet, or the work is blocked on something outside the repository (counsel, an external review, real accounts, hardware, a licensed feed).

**Implemented does not mean verified.** The gate suites and the demo run on scripted models, so they test the machinery and not model quality. Nothing has run against a real model, a real provider key, Windows or macOS, and nothing has had an external security review. `tickets/INDEX.md` is the live view; these pages are snapshots, and a snapshot can be stale. When a page and a package README disagree, the README (and the code) win.

## Rules for editing this folder

- **Say only what the code backs.** If something is not built, mark it **Status: planned**. Do not describe a command that does not exist; check `hades <command> --help` and the package README.
- **Refresh the label when a ticket finishes,** and say "as of" with a date.
- **Keep claims about other projects measured.** Say what the survey recorded and when, not more. Licenses and descriptions change; re-check at the time of any reuse.
- **No personal data, local paths or private machine details.** No realistic secrets: build any provider-format token from parts, because GitHub push protection rejects a complete one even in a document. `npm run check:secrets` finds them.
- **Do not change an accepted ADR.** A new ADR supersedes it. Changing a security invariant needs an ADR. The threat model is updated in the same change as the control it describes; its last section says how.
- **Prettier is the formatter.** Run `npx prettier --write knowledge` before committing.
