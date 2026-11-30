---
id: HV-082
title: Ops pack
phase: P4
epic: packs
area: packages/packs
status: partial
priority: p1
depends_on:
  - HV-064
reuse:
  - mode: new
---

## Goal

Release, platform (SRE, cloud) and incident cell; weekly ops review, threshold alerts, cloud hygiene sweep.

## Acceptance criteria

- [x] Cloud changes and deploys are reserved actions
- [ ] AWS skills carry their Apache-2.0 notices

## Notes

Partial: the second criterion is not met because no AWS skills were imported. headcount and agent-toolkit-for-aws were not read or copied, so there are no Apache-2.0 notices to carry; if AWS skills are imported later each needs an `origin` record, its upstream LICENSE and NOTICE, and a scanner pass (see the license policy).

- Pack: `ops-engineer` role; SOPs `ops-change`, `weekly-ops-review`, `threshold-alerts`, `cloud-hygiene-sweep`; five skills (release checklist, incident triage, weekly review, threshold alerts, hygiene sweep). The release team, platform team and incident cell are skills of the one roster role, because the Operations roster in `@hades/org` has one engineering role.
- Reserved actions: only `infra.apply` and `infra.deploy` carry a reserved class (`cloud-resource`, the only one the Operations ceiling lists as needing approval), only the release and incident skills ask for it, and the read-only skills say they change nothing. Tests: `packs.test.ts` ("operations guardrails"), plus the loader refusing any reserved class a department does not list.
- A SOP gate cannot be an approval: the engine takes gate evidence only from an agent's report and drops approvals, so the pack refuses `approval` as a requirement. The card is enforced at the gateway per call, not in SOP data.
- `infra.*` tools do not exist yet; the pack names them inside the ceiling. Scripted tests only.

## Progress

- 2026-11-30 partial: Ops pack done; no AWS skills imported so no Apache-2.0 notices to carry
