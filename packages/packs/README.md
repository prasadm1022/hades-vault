# @hades/packs

Department content as data, and a loader that checks it before anything is registered: role
templates, SOP definitions and skills. Adding a department's content never means changing the core.

Status: first public release (v3.0.0), no external security review. Do not describe it as production-ready.

## What is here

| Pack                   | Roles                                           | SOPs                                                                                         | Skills |
| ---------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------- | ------ |
| `software-development` | architect, implementer, reviewer, tester        | issue to draft PR, PR review assistant, nightly smoke test                                   | 8      |
| `maintenance`          | none (uses the software-development roles)      | backlog triage, security fix from a scan report, dependency-alert resolution                 | 3      |
| `research-development` | researcher, citation-checker                    | cited dossier, watch and diff, document ingest, experiment protocol                          | 5      |
| `executive`            | project-manager, chief-of-staff, intake-analyst | goal intake, portfolio planning, decision support                                            | 5      |
| `hr`                   | hr-talent, learning-reviewer                    | staffing request, performance review cycle, graduation review                                | 4      |
| `ops`                  | ops-engineer                                    | change, release and incident; weekly review; threshold alerts; cloud hygiene sweep           | 5      |
| `security`             | security-engineer                               | release security review, vulnerability scan, web baseline scan                               | 4      |
| `qa-audit`             | auditor                                         | internal audit, evaluation re-run, ledger audit                                              | 3      |
| `data`                 | data-analyst                                    | analytics report, data quality review                                                        | 2      |
| `finance`              | accountant                                      | invoice intake, payment run (drafts), monthly close, weekly spend review, forecast, tax prep | 6      |
| `treasury-trading`     | trader, risk-analyst                            | paper desk (analyst, debate, risk desk), backtest, cash view, live readiness (report only)   | 7      |
| `legal-compliance`     | counsel-assistant                               | compliance review, contract review, Legal approval record, policy analysis                   | 4      |
| `sales-support`        | support-agent                                   | support reply, refund request, pipeline review, account outreach                             | 4      |

The Marketing pack and `src/compliance` (consent, send gate, Legal approval check) are separate work (HV-102, HV-103) with their own READMEs and tests.

Each pack is a directory under `packs/<id>/`:

```
pack.json              id, department, version, license, description, and the full lists of roles, SOPs, skills
roles/<role-id>.json   a RoleTemplate from @hades/schemas
sops/<sop-id>.json     a SopDefinition from @hades/org
skills/<name>/SKILL.md the Agent Skills layout plus hades fields (see @hades/skills)
README.md              what the pack does, its guardrails, the tools it assumes
```

## Public API

```ts
import { loadAllPacks, installPacks } from "@hades/packs";

const packs = await loadAllPacks(); // reads packages/packs/packs; pass a root to use another folder
const report = await installPacks(packs, { roles, definitions, skills }, { level: "quarantine" });
```

| Export                                                 | What it does                                                                                                    |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `loadPack(dir, opts?)`, `loadAllPacks(root?, opts?)`   | Read and validate; any problem is a `PackError` with a stable `code`; nothing is half loaded                    |
| `installPacks(packs, targets, opts?)`                  | Register roles with `RoleRegistry`, SOPs with `SopRegistry`, skills with `SkillRegistry`                        |
| `grantViolation`, `requiresViolation`                  | The ceiling check for a role grant and for a skill's `requires`, usable by other packs' tests                   |
| `sopProblems`, `producibleKinds`                       | Whether the evidence a SOP asks for can be produced by the department's hands                                   |
| `verifyDossier`, `Dossier`                             | The citation check for research dossiers (R&D pack)                                                             |
| `parseScannerOutput`, `SCANNER_TOOLS`, `requirePin`    | Adapters for trivy, semgrep, gitleaks and ZAP reports, the scanner tool specs and the pin check (Security pack) |
| `runAuditChecks`, `auditExitCode`, `formatAuditReport` | The four deterministic audit checks behind `hades audit` (QA and Audit pack)                                    |

## What the loader refuses

A pack is data from outside the core, so the loader treats every file as untrusted input:

- Unknown keys, a bad id, a pack id that is not its folder name, a missing `README.md`.
- Anything in `roles/`, `sops/` or `skills/` that `pack.json` does not list, and a listed file that is absent. Links are refused.
- A role grant above its department's ceiling, the catch-all `*`, a bad tool pattern, or a tool whose name says it decides for the user or vaultd (approve, sign, override, grant, widen, hire, retire, secret, token, receipt). A reserved class is allowed only where the department's `approvalRequired` lists it.
- A role in another department, a team the department does not have, a tier above `teacher`, a default skill that is not in the pack.
- A SOP for another department, a task type outside it, a fourth fix round, a stage role outside the department roster, or evidence no hands in the department can produce.
- A skill with no license or a license that is not on the permissive allowlist, a name that is not its folder, a task type of another department, a request above the ceiling, a network tool without hosts, and anything the scanner blocks at `team` level.
- The same role, skill or SOP id in two packs, and two SOPs claiming one task type.

## How packs get trust

`installPacks` puts skills into **quarantine** unless you pass a level: a pack ships unsigned, because
the signing key is held by the security lead and never by an agent, and a quarantined skill gets no
tools and no network until a person reviews, signs and promotes it. At `team` and above the skills
registry refuses an unsigned skill and nothing from the pack is registered. A skill whose bytes
changed since `loadPack` is refused too (`changed-since-load`).

Role templates are wish lists: HR intersects each with the department ceiling at hire time. The
loader refuses a template that asks for more than the ceiling, so what a template says is what an
employee gets. A test checks that HR's intersection leaves every shipped grant unchanged.

## Tests, and what they prove

```
npm run typecheck -- packs
npx vitest run packages/packs
npx eslint packages/packs && npx prettier --check packages/packs
```

- `packs.test.ts`: every shipped pack loads; every skill has no scanner finding at any level; every grant of every role is inside the ceiling (and a property test shows widening a grant by a class the ceiling lacks is always refused); reserved classes appear only where listed; every SOP's gates can be met and an empty stage cannot advance; guardrails per department.
- `engine.test.ts`: each shipped SOP is run through the real `SopEngine` with a scripted executor, from brief to retro; the roles it names run its stages; evidence a pack adds is enforced; a veto stops the SOPs of every department that holds one until the user overrides it.
- `tokens.test.ts`: for every shipped role the layers org builds are intersected: never more than the template, no reserved class on a tainted run or an unplanned ticket, nothing while a skill is quarantined, and a cloud change only when run, ticket and skill all allow it. It also holds one expected failure that records a defect outside this package (see Known gaps).
- `loader.test.ts`: the refusals above, with a pack built in a temp folder, and `installPacks`.
- `dossier.test.ts`, `scanners.test.ts`, `audit.test.ts`: the three pieces of code, with hand-written samples and property tests.
- `finance.test.ts`, `treasury-trading.test.ts`, `legal-compliance.test.ts`, `sales-support.test.ts`, `hr.test.ts`: what each of those packs promises (drafts only and money is a reserved class; every order tool is paper and no tool holds a key; the Legal approval record gates Legal, Treasury and Marketing SOPs; sends stay drafts; graduation numbers equal the learning plane's), tied to `@hades/finance`, `@hades/trading`, `@hades/learning` and the compliance module where the skills name them. `sop-harness.ts` runs one pack SOP through the real SOP engine with a scripted executor.
- `qa-audit.test.ts` runs the audit checks against the real vault chain and the real finance ledger; `ops.test.ts` pins what an imported skill must carry (origin record and upstream notice).

These tests use scripted executors and no model, so they show the machinery works and that the data
is consistent. They say nothing about how well a model follows a skill.

## Adding a pack

Add `packs/<id>/` with the layout above, a `README.md` and tests for its own guardrails. The generic
tests pick it up on their own. If a role template holds a reserved class, list its tool in
`RESERVED_ALLOWED` in `test/packs.test.ts`, with the guardrail that allows it. A role id must be in
the department's roster in `@hades/org`, or HR cannot hire it and a test fails.

## Known gaps

- **Tool names are a contract nobody has fully built.** The packs name tools (`docs.write`, `org.proposal.write`, `git.draft_pr`, ...) inside the department ceilings. A tool the runtime does not offer is unavailable to the run; nothing here widens a ceiling.
- **Ceilings decide what is possible, and some are narrower than the tickets want.** Operations' deploy tools and Security's active scan are reserved actions, but Security's ceiling lists no reserved class, so an active scan cannot run at all; and the Data ceiling still has write classes, so read-only rests on the role template. Both are changes in `packages/org/src/departments.ts`.
- **Department rosters are fixed in `@hades/org`.** The tickets name sub-teams (release, platform, incident; AppSec, red team, detection; and so on). A role that is not in `DEPARTMENTS[...].teams` cannot be hired by `HumanResources`, so the packs express a sub-team as skills of the roster role. A test fails if a pack defines a role HR could not hire.
- **Hosts are fixed per skill.** The egress broker refuses a `net.fetch` grant with no host list, and permissions only narrow, so research skills carry a default list of public sources. To research other sites, install a personal copy of the skill with the hosts you want.
- **A skill with no hosts empties a run's tools once the skill layer is wired (not a pack problem).** `grantLayer` in `@hades/skills` puts `hosts: []` on every tool of a skill that declares no hosts, and `intersectGrant` in `@hades/org` drops every grant with an empty host list, so `buildTokenRequest` hands vaultd an empty skill layer and the run has no tools. Nothing wires `skillLayerFor` yet, so nothing is broken today. Either org should drop an empty host list only for tools that use the network, or `grantLayer` should put hosts only on those. `tokens.test.ts` has an expected-failure test (`it.fails`) that turns red when it is fixed.
- **Gates can only ask for an evidence kind.** `Evidence.kind` has no `legal-approval` kind, so SOPs that depend on Legal ask for a `citation` with ref `legal-approval:<id>`; the engine does not look behind a citation, and `src/compliance` checks the record at the send gate.
- **A test run counts for `ledger` and `paper` tools.** Finance and Treasury have no `exec`, `data` or `audit` tool and a built-in verify gate that is a test run, so `producibleKinds` treats ledger checks and paper-engine checks as deterministic checks.
- **Pack skills are unsigned.** There is no signing tool here and an agent must not hold the key.
- **`PACKS_ROOT` is found from `import.meta.url`.** From source it is `../packs`; in the bundle (`__HADES_BUNDLED__`, set by `scripts/build.mjs`) it is `./packs` beside `hades.mjs`, where the build copies the packs, and nowhere else. A `hades.mjs` moved away from that folder has no packs.

## Decisions

- **A pack may only make the loop stricter.** `SopDefinition` has no permission fields, and the loader adds no way to give a pack more.
- **Fail closed on anything unlisted.** Nothing rides along in a pack unless `pack.json` names it.
- **Writing notes is not read-only.** Software Development's ceiling has no `docs.*` tool, so planning and review notes use `fs.write`, capped per run. A role that can write notes could edit source. The independence of a review rests on the engine refusing the builder as reviewer, not on read-only hands.
