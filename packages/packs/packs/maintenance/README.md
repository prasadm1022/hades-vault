# Maintenance pipelines

Three recurring pipelines for software teams, as SOP data for the software-development department:
backlog triage, security fixes from a scan report, and dependency-alert resolution. Any pull request
they open is a draft, and the triage opens none.

| SOP                           | Task type                                | Output                                                             |
| ----------------------------- | ---------------------------------------- | ------------------------------------------------------------------ |
| `backlog-triage`              | `software-development.backlog-triage`    | One row per issue and a summary. Proposals only                    |
| `security-fix`                | `software-development.security-fix`      | Draft pull requests that fix findings from a Security scan report  |
| `dependency-alert-resolution` | `software-development.dependency-update` | Draft pull requests with the smallest upgrades that fix the alerts |

The pack has no roles. It uses the software-development roles (architect, implementer, reviewer, tester)
and its skills are routed by task type. `dependency-update` is also a task type the keyword router
produces, so a bumped dependency ticket lands here rather than in the department default.

## Security scan and fix

Scanning is the Security department's job (`security` pack, `scan.*` tools); the fix is a
software-development job (`github.pr.draft`, `fs`, `git`). Neither department's ceiling has both, so
the pipeline is split in two tickets joined by a contract: Security's report is the input here, and the
fix ticket says what to re-scan. The fix does not suppress a finding, and the pull request never
carries exploit detail or a secret.

## Draft pull requests only

- The skills that open pull requests ask only for `github.pr.draft`, and no skill asks for a merge, push, label or comment tool.
- Their deliver stages say never to mark a pull request ready, merge it or deploy, and the build stages never touch the default branch.
- Opening the draft is an external write: it needs a receipt bound to its exact arguments.

## Known gaps

- The triage reads an exported file because no tool in the ceiling reads or changes issues. Closing, merging and labelling stay with people.
- The dependency skill declares the public package registries as hosts; whether the sandbox applies a host list to a package manager depends on the runtime.
- Scripted tests only: they run each SOP through the engine, not a model.
