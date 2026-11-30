---
name: hades-add-department
description: How to add or change a department in hades-vault: its definition, role templates, SOPs, guardrails, hands ceiling, skills and tests. Use when editing packages/org/src/departments.ts or roles.ts, building a department pack under packages/packs, or reviewing one.
license: MIT
version: 0.1.0
---

# Adding a department

A department is data plus a pack. The company creates departments only with the user's approval (an approval card of kind `new-department`), so a contribution proposes one; it never lets the system create one by itself.

## Where things live

| What                                                  | Where                                                                                |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `DepartmentId` enum, `DepartmentSpec`, `RoleTemplate` | `packages/schemas/src/org.ts` (shared contract: changes go through the orchestrator) |
| Department definitions (the 13 in the plan)           | `packages/org/src/departments.ts`, validated against `DepartmentSpec` at import      |
| Built-in role templates                               | `packages/org/src/roles.ts`                                                          |
| Role templates, SOPs, skills and pipelines            | `packages/packs/` (one pack per department or group)                                 |
| Plan and guardrails                                   | `knowledge/plan/departments.md`                                                      |

## Steps

1. **Propose it.** Write down the department's purpose, wave, teams and why an existing department cannot do it. Open a ticket. If the id is new, the `DepartmentId` enum in `@hades/schemas` must change, which needs the orchestrator.
2. **Define it.** Fill in `title`, `wave`, `arrivesWeek` (and `arrivalCondition` if it depends on something), `teams` (name and role ids), `guardrails` (plain sentences saying what it must not do), `hasVeto`, `ceiling`, `approvalRequired` and `tasks` (the vocabulary for `<department>.<task>` task types).
3. **Set the ceiling.** Start with the narrowest grants that let the roles work: tool glob plus action classes. Hands never exceed the ceiling whatever a role or skill asks for.
   - A reserved class (money, trading, credential, cloud-resource, publish, irreversible) in a ceiling must also appear in `approvalRequired`. The ceiling only makes the action possible; every use still needs a human-approved card and a receipt.
   - Read-only departments (Data and Analytics) have no write classes.
   - Treasury and Trading never holds withdraw-capable credentials, and every order tool is paper only.
   - Only Security, Legal and Compliance, and QA and Internal Audit hold vetoes. A veto can be overridden only by the user, with a card.
4. **Write role templates.** Each has an id, title, team, description, default skills, default grants and a default tier of `teacher`. Grants are a wish list: HR intersects them with the ceiling. New employees start at G0 for every task type. No role may approve on the user's behalf or widen anyone's hands. Generic roles (project manager, reviewer, tester) can be hired into any department.
5. **Write the SOPs.** Every team runs brief, plan, build, verify, review, deliver, retro. Each stage names the evidence it needs, and at most 3 fix rounds are allowed before escalation. Pipelines are data the SOP engine can run, not code.
6. **Write the skills.** Follow `hades-skill-authoring`: permissive per-skill license, a minimal `requires`, scanner clean. Imported material follows `hades-license-policy`.
7. **Test it** (see below), update `knowledge/plan/departments.md`, and add a row to the threat model if the department introduces a new way to reach money, credentials or publishing.

## Tests every department needs

- The definition parses with `DepartmentSpec`, and `reservedInCeiling` is covered by `approvalRequired`.
- Role templates validate, and their grants intersect to a subset of the ceiling.
- Every skill in the pack passes the validator, the scanner and the license check.
- A scripted run through the SOP reaches `deliver` with evidence, and fails closed when evidence is missing.
- A reserved action without a card is denied, and a tainted run loses the reserved classes in this department.
- A department with a veto blocks a ticket from reaching `deliver` until the user overrides.
- The department does not exist before its wave, and the budget envelope exists when it does.
- Tests use the scripted provider, fake clocks and fake ports. No network.

## Do not

- Put an approval, signing or credential-rotation capability in a role template.
- Let a pack declare grants outside its department ceiling.
- Treat a gate pass on scripted providers as evidence the department works well. It shows the machinery runs.
