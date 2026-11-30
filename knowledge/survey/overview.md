# Survey overview

hades-vault started as a survey of 94 public repositories and a plan for building an agentic framework from the useful parts. This folder keeps the survey and the plan in a form that is safe to publish. The survey was read on 2026-11-28. Where the project later decided differently (MIT instead of Apache-2.0, a TypeScript-only core on `node:sqlite`), the [ADRs](../adr/README.md) say so.

## What hades-vault is

hades-vault is an AI company that you direct as CEO. You give it a goal. The core turns the goal into a charter that you confirm, splits it into tickets and routes them to a lead department. That department's head reuses a team or asks HR to staff a new one with a project manager and the roles the work needs. The team runs a fixed loop of brief, plan, build, verify, review, deliver and retro until you sign off.

Under the company sits the trust kernel. A separate vault process (`vaultd`) holds every key. Agents hold handles and expiring tokens, never secrets, and no agent can approve its own money or irreversible actions.

## Findings

- **Employees learn, within limits.** Each employee has a brain (a model tier picked per task, memory, skills and strategy notes) and hands (tools reached only through the vaultd gateway). Claude Code, Codex or Qoder start as the teacher. Every run is recorded, mistakes become lessons and repeated successes become shared skills. A task type moves to the employee's own model only after it passes held-out tests, and moves back automatically if quality drops. See [learning](../plan/learning.md).
- **Expectations are honest.** Narrow, repeated work (lint fixes, tests, dependency bumps, reports) is expected to graduate. Novel and complex work will keep needing the teacher, and the plan measures that dependence per task type.
- **The core runs the company, with limits.** It decides routing, staffing, priorities and spending inside budgets the user signs. Money, live trading, credentials, cloud resources, publishing and irreversible actions always come to the user as approval cards. See [operating model](../plan/operating-model.md).
- **Departments arrive in three waves.** Wave 1 is Executive Office, Software Development, R&D and HR. Wave 2 is Ops, Security, Finance, QA and Audit, and Data. Wave 3 is Legal and Compliance, Marketing and Treasury and Trading, which stays on paper until live gates pass. See [departments](../plan/departments.md).
- **Every module has a usable source and a gap.** The gaps are new code: mostly connectors (email, bank, CRM, ads, broker), a permissive double-entry ledger and a durable workflow engine. See [capability map](capability-map.md).
- **Reuse is decided by license.** The plan registers 118 components: 11 copied, 60 adapted, 23 integrated as separate tools, 12 reimplemented clean-room and 12 used as reference. See [reuse strategy](reuse-strategy.md).

## The surveyed repositories

All 94 repositories are forks of public projects, read through the GitHub API. The license column below is what each repository declares at its root.

| License group        | Repos | Detail                                                       |
| -------------------- | ----- | ------------------------------------------------------------ |
| Permissive           | 74    | 45 Apache-2.0, 29 MIT                                        |
| Copyleft             | 12    | 6 AGPL-3.0, 5 GPL-3.0, 1 LGPL-2.1                            |
| Custom or no license | 8     | 4 custom license text, 4 with no license found at the root   |
| **Total**            | 94    |                                                              |

Of the 94, 40 scored 3 or more for fit and feed the plan; the other 54 contribute ideas at most. Six are off-scope (scored 0 to 2) and nothing from them is used. A second pass re-checked the repositories that first scored 4 or 5 and lowered several. For example paperclip fell from 4 to 3 because its budget code is tied to its own server.

The [catalog](repo-catalog.md) lists all 94. [Useful repos](useful-repos.md) says what each of the 40 contributes.

## How far to trust this folder

- Fit scores and descriptions are the survey's judgment on 2026-11-28. Repositories change.
- License facts must be re-checked at copy time. The root license of a repository is not always the license of the file you copy, and the two disagree for several repositories in the survey (see [useful repos](useful-repos.md#license-notes)).
- The per-repository deep dives from the survey are not part of this repository. Anything the build relies on is stated in the tickets' `reuse:` fields and in these documents.
- Nothing here is legal advice. Questions about provider terms need a lawyer (see [provider terms](../policies/provider-terms.md)).

## Related documents

- [Operating model](../plan/operating-model.md), [departments](../plan/departments.md), [learning](../plan/learning.md), [build plan](../plan/build-plan.md), [open decisions](../plan/open-decisions.md)
- [Architecture overview](../architecture/overview.md)
- [License and reuse policy](../policies/license-and-reuse.md)
