# @hades/packs

Department content as data, and a loader that checks it before anything is registered: role
templates, SOP definitions and skills. Adding a department's content never means changing the core.

Status: pre-release, no external security review. Do not describe it as production-ready.

## What is here

| Pack                   | Roles                                    | SOPs                                                       | Skills |
| ---------------------- | ---------------------------------------- | ---------------------------------------------------------- | ------ |
| `software-development` | architect, implementer, reviewer, tester | issue to draft PR, PR review assistant, nightly smoke test | 8      |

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

| Export                                               | What it does                                                                                  |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `loadPack(dir, opts?)`, `loadAllPacks(root?, opts?)` | Read and validate; any problem is a `PackError` with a stable `code`; nothing is half loaded  |
| `installPacks(packs, targets, opts?)`                | Register roles with `RoleRegistry`, SOPs with `SopRegistry`, skills with `SkillRegistry`      |
| `grantViolation`, `requiresViolation`                | The ceiling check for a role grant and for a skill's `requires`, usable by other packs' tests |
| `sopProblems`, `producibleKinds`                     | Whether the evidence a SOP asks for can be produced by the department's hands                 |
| `verifyDossier`, `Dossier`                           | The citation check for research dossiers (see R&D)                                            |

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
- `engine.test.ts`: each shipped SOP is run through the real `SopEngine` with a scripted executor, from brief to retro; the roles it names run its stages; evidence a pack adds is enforced.
- `loader.test.ts`: the refusals above, with a pack built in a temp folder, and `installPacks`.

These tests use scripted executors and no model, so they show the machinery works and that the data
is consistent. They say nothing about how well a model follows a skill.

## Known gaps

- **Tool names are a contract nobody has fully built.** The packs name tools (`docs.write`, `org.proposal.write`, `github.pr.draft`, ...) inside the department ceilings. A tool the runtime does not offer is unavailable to the run; nothing here widens a ceiling.
- **Department rosters are fixed in `@hades/org`.** The tickets name sub-teams (release, platform, incident; AppSec, red team, detection; and so on). A role that is not in `DEPARTMENTS[...].teams` cannot be hired by `HumanResources`, so the packs express a sub-team as skills of the roster role. A test fails if a pack defines a role HR could not hire.
- **Hosts are fixed per skill.** The egress broker refuses a `net.fetch` grant with no host list, and permissions only narrow, so research skills carry a default list of public sources. To research other sites, install a personal copy of the skill with the hosts you want.
- **Pack skills are unsigned.** There is no signing tool here and an agent must not hold the key.
- **`PACKS_ROOT` is found from `import.meta.url`.** A bundled build must pass the packs folder to `loadAllPacks`.

## Decisions

- **A pack may only make the loop stricter.** `SopDefinition` has no permission fields, and the loader adds no way to give a pack more.
- **Fail closed on anything unlisted.** Nothing rides along in a pack unless `pack.json` names it.
- **Writing notes is not read-only.** Software Development's ceiling has no `docs.*` tool, so planning and review notes use `fs.write`, capped per run. A role that can write notes could edit source. The independence of a review rests on the engine refusing the builder as reviewer, not on read-only hands.
