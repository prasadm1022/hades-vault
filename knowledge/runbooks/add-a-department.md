# Add or change a department

A department is **data plus a pack**: a definition in `@hades/org` (its teams, guardrails and hands ceiling) and a pack in `@hades/packs` (role templates, SOPs and skills). Adding one does not mean changing the core. The company never creates a department by itself: a new one needs the CEO's approval (an approval card of kind `new-department`), so a contribution proposes one.

This runbook is the human version of the [`hades-add-department` skill](../../.claude/skills/hades-add-department/SKILL.md), which Claude Code loads when you edit these files. The thirteen existing departments are in [departments](../plan/departments.md). Commands here exist today; anything that does not is marked **Status: planned**.

## Where things live

| What                                                          | Where                                                                                                           |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `DepartmentId` enum, `DepartmentSpec`, `RoleTemplate`, `Wave` | `packages/schemas/src/org.ts`. A shared contract: a work package does not change it, the orchestrator does      |
| The definitions                                               | `packages/org/src/departments.ts`, validated against `DepartmentSpec` when the module loads                     |
| Built-in role templates                                       | `packages/org/src/roles.ts`: a small set so the loop runs end to end                                            |
| A department's pack                                           | `packages/packs/packs/<id>/`: `pack.json`, `roles/*.json`, `sops/*.json`, `skills/<name>/SKILL.md`, `README.md` |

## Steps

1. **Propose it.** Write down the department's purpose, wave, teams, why no existing department can do the work, and which reserved classes (money, trading, credential, cloud-resource, publish, irreversible) it would touch. Open a ticket. If the id is new, the `DepartmentId` enum must change, which needs the orchestrator.

2. **Define it** in `packages/org/src/departments.ts`. The fields are `id`, `title`, `wave` (1, 2 or 3), `arrivesWeek`, an optional `arrivalCondition`, `teams` (a name and role ids), `guardrails` (plain sentences saying what it must not do), `hasVeto`, `ceiling`, `approvalRequired` and `tasks`. The `tasks` list is the vocabulary for task types, written `<department>.<task>`, with keywords used for matching; the first match wins. A bad edit fails when the module is imported, not at run time.

3. **Set the ceiling as narrow as the work allows.** An entry is a tool pattern plus action classes. Hands never exceed it, whatever a role or skill asks for.
   - A reserved class in a ceiling must also be listed in `approvalRequired`. The ceiling only makes the action possible; every use still needs a human-approved card and a single-use receipt.
   - Read-only departments carry no write class.
   - Treasury & Trading never holds a withdraw-capable credential, and every order tool is paper only.
   - Only Security, Legal & Compliance and QA & Audit hold vetoes. A new veto holder is a design decision for the CEO.

4. **Write the role templates** as JSON in `packs/<id>/roles/`. Each has an id, title, team, description, default skills, default grants and a default tier of `teacher`. Grants are a wish list: HR intersects them with the ceiling when it hires, and the loader refuses a template that asks for more. New employees start at G0 for every task type. A role id must be in the department's roster in `departments.ts`, or HR cannot hire it. A role may not approve, sign, grant, hire, retire or hold secrets, tokens or receipts; the loader refuses tool names that say so.

5. **Write the SOPs** as JSON in `packs/<id>/sops/`. Every team runs brief, plan, build, verify, review, deliver and retro. Each stage names the evidence it needs, and the loop allows at most three fix rounds before it escalates to the CEO. A pack can only make the loop stricter: a SOP has no permission fields, cannot remove a built-in gate and cannot raise the limit of three. The loader refuses a SOP that asks for evidence no hands in the department can produce.

6. **Write the skills.** Follow the [`hades-skill-authoring` skill](../../.claude/skills/hades-skill-authoring/SKILL.md): a permissive per-skill `license:`, a minimal `requires` block, hosts for any network tool, a name that matches its folder, and no scanner findings. Imported material follows the [license and reuse policy](../policies/license-and-reuse.md), and community skills are never bulk-installed. Pack skills ship unsigned and are installed in quarantine until the security lead signs and promotes them; no agent holds that key.

7. **Wire the pack.** `pack.json` lists every role, SOP and skill; anything it does not name is refused. `loadPack` and `installPacks` do the rest. A department's tools must exist in the runtime or a connector, or they are simply unavailable to the run.

8. **Test it.** Add tests for the department's own guardrails next to the generic ones, which pick a new pack up on their own.

   ```
   npm run typecheck -- org
   npm run typecheck -- packs
   npx vitest run packages/org packages/packs
   npx eslint packages/org packages/packs && npx prettier --check packages/org packages/packs
   npm run check:license
   ```

   What every department needs, as in the skill:
   - The definition parses with `DepartmentSpec`, and every reserved class in the ceiling is in `approvalRequired`.
   - Role templates validate, and their grants intersect to a subset of the ceiling.
   - Every skill passes the validator, the scanner and the license check.
   - A scripted run through the SOP reaches `deliver` with evidence, and fails closed when evidence is missing.
   - A reserved action without a card is denied, and a tainted run loses the reserved classes in this department.
   - A department with a veto blocks a ticket from reaching `deliver` until the CEO overrides it.
   - The department does not exist before its wave, and its budget envelope exists when it does.
   - Tests use scripted providers, fake clocks and fake ports. No network.

9. **Document it.** Update [departments](../plan/departments.md) in the same change, and the packs README. If the department opens a new way to reach money, credentials or publishing, add a row to the [threat model](../security/threat-model.md). A new action class, or a change to which classes are reserved, needs an ADR.

10. **Ask for a review** against the [security invariants](../policies/security-invariants.md). The `security-reviewer` agent in `.claude/agents/` gives a first pass; it does not replace a human review.

## Rollout

A department is offered only when its wave arrives (`departmentsByWeek`), and a goal whose best match is a department that has not arrived is not routed to it. HR cannot staff a department until a pack supplies its role templates. The CEO approves the new department, and budgets are set by envelope per department. **Status: planned** for any command that creates a department from the CLI: today it is a code change.

## Do not

- Put an approval, signing or credential-rotation capability in a role template.
- Let a pack declare grants outside its department ceiling, or use the catch-all `*`.
- Add a veto, a reserved class or a new tier without the CEO's decision.
- Treat a gate pass on scripted providers as evidence the department works well. It shows the machinery runs.
