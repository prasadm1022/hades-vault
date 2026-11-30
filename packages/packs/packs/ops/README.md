# Operations pack

Release, platform and incident work for one operations engineer role. Reads freely; every cloud
change and deploy is a reserved action that stops for the CEO's card.

| Part   | What                                                                                                                                                                                                                 |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Roles  | `ops-engineer`                                                                                                                                                                                                       |
| SOPs   | `ops-change` (department default, `.release`, `.incident`, `.maintenance`, `.monitoring`), `weekly-ops-review` (`.weekly-review`), `threshold-alerts` (`.threshold-alert`), `cloud-hygiene-sweep` (`.hygiene-sweep`) |
| Skills | `release-checklist`, `incident-triage`, `weekly-ops-review`, `threshold-alerts`, `cloud-hygiene-sweep`                                                                                                               |

## Cloud changes and deploys are reserved actions

- The only tools with a reserved class are `infra.apply` and `infra.deploy`, granted to `ops-engineer` with `cloud-resource` and nothing else. The Operations ceiling lists `cloud-resource` as needing approval, so every call needs a human-approved card and a single-use receipt bound to its exact arguments; a tainted run loses the class.
- Only `release-checklist` and `incident-triage` ask for `cloud-resource`. The weekly review, the threshold alerts and the hygiene sweep are read-only and say so; the hygiene sweep proposes cleanup as a list of actions for the CEO to approve one by one.
- A SOP gate cannot be an approval (the engine takes evidence only from an agent's own report and drops approvals), so the guarantee is at the gateway, not in the SOP data. The SOP text tells the team what will happen: the run stops on the card and never retries a denied one.

## Sub-teams

The tickets name a release team, a platform team (SRE, cloud) and an incident cell. The Operations
roster in `@hades/org` has one engineering role, so these are skills of `ops-engineer`.

## Backups and restores are tested

The weekly review's test run is a restore test in the sandbox, so its verify stage needs `test-run`
evidence that something was actually restored.

## Tools the pack assumes

`infra.status`, `infra.logs`, `infra.cost`, `infra.plan` (read); `infra.apply`, `infra.deploy` (`cloud-resource`); `fs.*`; `exec.run`. None of the `infra.*` tools exists yet; an absent tool is unavailable, never a wider grant.
