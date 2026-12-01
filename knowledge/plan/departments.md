# Departments

hades-vault has thirteen departments. They exist as data in [`packages/org/src/departments.ts`](../../packages/org/src/departments.ts), validated against `DepartmentSpec` when the module loads. This page mirrors that file as of 2026-12-01 (commit `9c217a6` and later). If the two disagree, the code is right and this page is stale.

A department is a name, a wave, the teams it can form, the roles on each team, guardrails written as plain sentences, whether it holds a veto, and a **hands ceiling**: the most any employee in it can ever be granted. Nothing a role template, a skill or a lesson asks for can go above the ceiling ([invariant 2](../policies/security-invariants.md)).

## Teams, waves and vetoes

Waves are the order in which departments become available (see the [build plan](build-plan.md)). `arrivesWeek` is the week of the original plan, and `departmentsByWeek(week)` filters on it. `@hades/org` offers only wave 1 by default.

| Department           | Id                     | Wave | Week | Team and roles                                                             | Veto |
| -------------------- | ---------------------- | ---- | ---- | -------------------------------------------------------------------------- | ---- |
| Executive Office     | `executive`            | 1    | 14   | office: project-manager, chief-of-staff, intake-analyst, reviewer          | no   |
| Software Development | `software-development` | 1    | 14   | delivery: project-manager, architect, implementer, reviewer, tester        | no   |
| Research & Dev       | `research-development` | 1    | 14   | research: project-manager, researcher, citation-checker, reviewer          | no   |
| HR                   | `hr`                   | 1    | 14   | talent: project-manager, hr-talent, learning-reviewer, reviewer            | no   |
| Operations           | `ops`                  | 2    | 28   | operations: project-manager, ops-engineer, reviewer                        | no   |
| Security             | `security`             | 2    | 28   | security: project-manager, security-engineer, reviewer                     | yes  |
| Finance              | `finance`              | 2    | 28   | finance: project-manager, accountant, reviewer                             | no   |
| QA & Audit           | `qa-audit`             | 2    | 28   | audit: project-manager, auditor, tester                                    | yes  |
| Data & Analytics     | `data`                 | 2    | 28   | analytics: project-manager, data-analyst, reviewer                         | no   |
| Legal & Compliance   | `legal-compliance`     | 3    | 38   | legal: project-manager, counsel-assistant, reviewer                        | yes  |
| Marketing            | `marketing`            | 3    | 38   | growth: project-manager, marketer, reviewer                                | no   |
| Treasury & Trading   | `treasury-trading`     | 3    | 38   | trading: project-manager, trader, risk-analyst                             | no   |
| Sales & Support      | `sales-support`        | 3    | 38   | support: project-manager, support-agent, reviewer (after a product exists) | no   |

Three departments hold a veto: Security, QA & Audit, and Legal & Compliance. A veto blocks a ticket from reaching `deliver`. Only the human CEO can override it, through a card that names who vetoed and why (`VetoDesk` in `@hades/org`).

## Ceilings, approvals and guardrails

A ceiling entry is a tool pattern and the action classes allowed on it. A reserved class (`money`, `trading`, `credential`, `cloud-resource`, `publish`, `irreversible`) can sit in a ceiling only if it is listed under "Needs a card", and then each use still needs a human-approved card and a single-use receipt. The ceiling only makes the action possible.

| Department           | Ceiling                                                                                                                       | Needs a card     | Guardrails in the definition                                                                                                                      |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Executive Office     | `fs.read` read; `docs.*`, `org.*` read and write-local                                                                        | none             | Proposes charters and routing; only you confirm a charter. Cannot approve its own spending, new departments or sign-offs.                         |
| Software Development | `fs.*`, `git.*`, `exec.*` read and write-local; `github.pr.draft` read and write-external; `deploy.*` read and cloud-resource | `cloud-resource` | Draft PRs only; production deploys need your approval. Never merges to the default branch on its own.                                             |
| Research & Dev       | `net.fetch` read; `fs.*`, `docs.*` read and write-local                                                                       | none             | Reads the web through the vault and cites every claim. Fetched content taints the run; nothing it reads can grant new permissions.                |
| HR                   | `org.*` read and write-local; `fs.read` read                                                                                  | none             | Hires from role templates within the ceiling and cannot widen anyone's hands. Retires an employee after 2 failed reviews or any guardrail breach. |
| Operations           | `fs.*`, `exec.*` read and write-local; `infra.*` read and cloud-resource                                                      | `cloud-resource` | Infrastructure changes need your approval. Backups and restores are tested before they are trusted.                                               |
| Security             | `fs.read` read; `scan.*`, `exec.*` read and write-local                                                                       | none             | Can veto releases; only you can override. Never holds or reads secret values; scans run read-only.                                                |
| Finance              | `ledger.*`, `payments.draft`, `fs.*` read and write-local                                                                     | none             | Drafts payments; you execute at the bank. Keeps a double-entry ledger; no money moves from inside hades.                                          |
| QA & Audit           | `fs.read` read; `audit.*`, `exec.test` read and write-local                                                                   | none             | Can veto releases that fail its checks. Independent of the teams it audits: read-only on their work.                                              |
| Data & Analytics     | `fs.*`, `data.*`, `net.fetch` read only                                                                                       | none             | Works on copies and aggregates; no personal data leaves the vault. External data is read-only and taints the run.                                 |
| Legal & Compliance   | `docs.*` read and write-local; `fs.read` read                                                                                 | none             | Must approve before any marketing send or live trade. Can veto. Drafts documents; never signs on your behalf.                                     |
| Marketing            | `docs.*`, `fs.*`, `email.draft` read and write-local; `publish.*` read and publish                                            | `publish`        | Every send or publish needs legal sign-off and your approval. Opt-in contacts only; no scraping sites that forbid it.                             |
| Treasury & Trading   | `paper.*`, `fs.*` read and write-local; `market.*` read                                                                       | none             | Paper only until 30 clean days and an external review. No withdraw-capable keys. Legal must approve before any live trade.                        |
| Sales & Support      | `docs.*`, `crm.*`, `email.draft` read and write-local                                                                         | none             | Answers from approved knowledge; refunds and discounts need your approval. Drafts replies; sends only through the approval path.                  |

Two ceilings are worth reading closely. Finance's holds `payments.draft` as a local write, so finance can prepare a payment but no tool in its hands can make one. Treasury & Trading's holds only paper-engine tools: no `trading`, `money` or `credential` class can ever reach those hands, which is [invariant 9](../policies/security-invariants.md) expressed as data ([ADR 0006](../adr/0006-paper-only-trading.md)).

## Why these shapes

- **Ops is separate from Security,** so the team that runs the servers is not the team that audits them.
- **QA & Audit is independent.** It is read-only on other teams' work and is meant to run deterministic checks the core cannot change (HV-088, partial).
- **Treasury & Trading accepts that no edge may ever appear.** Earning returns is not assured, and the plan allows the paper desk to stay on paper for good.
- **Sales & Support is first to cut** if the schedule slips, and arrives only once a product exists (HV-106, deferred).
- **Departments are created only with your approval.** A contribution proposes one; the company never creates one by itself.

## What exists today

Status is computed from tickets as of 2026-12-01 (`tickets/INDEX.md` is live). **implemented** means every ticket behind it is `done`; it does not mean the department works well with a real model. The gates run on scripted providers.

| Part                                                  | Status                                                                                                                   |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| The thirteen definitions, as data                     | **implemented** (HV-048)                                                                                                 |
| Executive Office, HR, Software Development, R&D packs | **implemented** (HV-064, HV-065, HV-066)                                                                                 |
| Security pack and maintenance pipelines               | **implemented** (HV-083, HV-084)                                                                                         |
| Data pack                                             | **implemented** (HV-089)                                                                                                 |
| Ops pack                                              | **partial** (HV-082): no cloud skills imported                                                                           |
| QA & Audit pack                                       | **partial** (HV-088)                                                                                                     |
| Full HR pack                                          | **partial** (HV-090)                                                                                                     |
| Finance pack                                          | **implemented** (HV-087): drafts only; the ledger and reports it uses are done (HV-085, HV-086)                          |
| Legal & Compliance and Marketing packs                | **partial** (HV-101, HV-102): the consent and send gate is done (HV-103) and the site-terms register is partial (HV-104) |
| Treasury & Trading pack                               | **planned** (HV-095)                                                                                                     |
| Sales & Support pack                                  | **planned**, deferred (HV-106)                                                                                           |

Until a pack supplies role templates, HR cannot staff a department. `@hades/org` ships a small set of built-in roles so the loop runs end to end, and a goal whose best match is a department that has not arrived is not routed to it.

## Changing a department

See the [add a department runbook](../runbooks/add-a-department.md) and the `hades-add-department` skill in `.claude/skills/`. Whoever changes a definition updates this page in the same change.
