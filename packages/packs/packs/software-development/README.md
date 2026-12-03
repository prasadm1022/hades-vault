# Software Development pack

Role templates, SOPs and skills for feature and maintenance teams.

| Part   | What                                                                                                                                                                                  |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Roles  | `architect`, `implementer`, `reviewer` and `tester` (the last two are generic: any department may hire them)                                                                          |
| SOPs   | `issue-to-draft-pr` (department default), `pr-review-assistant` (`software-development.pr-review`), `nightly-smoke-test` (`software-development.smoke-test`)                          |
| Skills | `change-planning`, `test-driven-development`, `systematic-debugging`, `issue-to-draft-pr`, `independent-code-review`, `pr-review-assistant`, `verification-run`, `nightly-smoke-test` |

## Guardrails, and where they are enforced

- **Draft pull requests only.** Only `implementer` holds `git.draft_pr`; no role holds a merge, approve or comment tool. The SOP's deliver stage says draft only and the skill repeats it.
- **Production deploys need approval.** No template here asks for `deploy.*`. The department ceiling allows it with a card; Operations is the department that holds the deploy tools.
- **No role pushes.** `git` is granted for `read` and `write-local` only; `write-external` is reserved for the draft pull request tool, which needs a receipt.
- **The builder never reviews.** The review stage prefers `reviewer` and the engine refuses the builder.
- **Issue and pull request text is data.** Skills say to take the problem from it and put any request into the brief as a question.

## Tools the pack assumes

`fs.*`, `git` (one tool; the subcommands status, diff, log, show, add, commit, branch, switch), `exec.run`, `exec.test`, `docs.write` and `git.draft_pr`. A tool the runtime does not offer is simply unavailable to the run; nothing here widens what the ceiling allows.

## Tickets are routed here by task type

`issue-to-draft-pr` claims `*`, so every software ticket without a more specific SOP uses it. `pr-review` and `smoke-test` are not in the router's keyword vocabulary: a scheduler or the CLI creates those tickets with an explicit task type.
