# Contributing

Thank you for helping. hades-vault is pre-release and has not had an external security review, so the most valuable contributions are careful ones: tests that try to break a control, reviews that read the trust kernel as an attacker would, and documentation that says only what is true.

By taking part you agree to follow the [code of conduct](CODE_OF_CONDUCT.md). Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md), and never in a public issue.

## Ways to help

- Pick up a ticket (below).
- Review a change against the [security invariants](knowledge/policies/security-invariants.md) and the [threat model](knowledge/security/threat-model.md).
- Write abuse-case tests: replayed receipts, swapped arguments, tainted runs, path traversal, planted secrets.
- Improve a runbook or a package README so it matches what the code does.
- Report a bug or propose a connector with an issue.

## Set up

Node 22 and npm. See the [dev setup runbook](knowledge/runbooks/dev-setup.md).

```
npm ci
npm run check
```

`npm run check` runs formatting, lint, typecheck, tests, the license check, the secret-literal check and the ticket check. A pull request needs it green.

## Work from tickets

The build plan is `tickets/HV-###-slug.md`. Each ticket has a goal, acceptance criteria as checkboxes, and a status.

```
npm run tickets -- next --area packages/vault     # unblocked tickets, p0 first
npm run tickets -- status HV-012 in-progress
```

- Open or claim a ticket before starting, and say so in an issue or the pull request.
- Tick a criterion only when you ran it and saw it pass. Mark a ticket `done` only when every criterion is ticked and has a test or a document behind it. Otherwise use `partial` and list the gaps in the ticket.
- Do not edit `tickets/INDEX.md` by hand; run `npm run tickets -- index`.
- Gate suites run on scripted providers. They test the machinery, not model quality. Say so in anything you write about them.

## Code conventions

The short version; `CLAUDE.md` has the full list.

- TypeScript strict, ESM only, Node 22. Import other packages only as `@hades/<name>`. Depend on the port interfaces in `@hades/schemas`, not on another package's implementation.
- Validate every external input with zod: files, sockets, model output, tool output, CLI flags. Fail closed.
- Money is a decimal string of integer minor units, never a float. Hash structured data with `canonicalJson` and bind receipts with `hashArgs`.
- Tests live in `packages/<name>/test/*.test.ts`. They are deterministic, use no network and no real sleeps, and cover failure and abuse cases as well as the happy path.
- No secret value in any log, error, trace or test snapshot.
- Every package has a `README.md` that says what works, what is simulated and the known gaps.

## Security-sensitive changes

Changes to `vaultd`, the gateway, egress, tokens, receipts, approvals, taint, skills, the learning plane, connectors, the console or goal intake need extra care.

- Read the nine invariants. Do not weaken one. An invariant changes only through an ADR approved by the project owner.
- Add a test that fails if your control is removed.
- Update the threat model row your change touches.
- Ask for a security review in the pull request. The `security-reviewer` agent in `.claude/agents/` is one way to get a first pass; it does not replace a human review.

## Using outside code

- Only permissive code (MIT, Apache-2.0, BSD, ISC and the other licenses on the allowlist) may be copied or adapted. Keep its notices, put vendored files under `third_party/` with an `ORIGIN.json`, and run `node scripts/third-party-notices.mjs`.
- Copyleft code runs only as a separate, pinned, unmodified process, or is rebuilt clean-room. Code with no license is reference only.
- Contributions are accepted under the project's MIT license. There is no contributor license agreement.
- Details: [license and reuse policy](knowledge/policies/license-and-reuse.md).

## Commits and pull requests

- One short line with a conventional prefix: `feat(vault): keystore`, `fix(org): router tie`, `docs: threat model`. No body.
- Keep a pull request to one ticket where you can. Fill in the template: what changed, which ticket, and the checklist.
- Several agents can work in one checkout. In that setting commit only your own paths with `scripts/agent-commit.sh "message" <path>...` and follow [the working protocol](knowledge/engineering/agent-protocol.md). Ordinary contributors use ordinary git.

## Documentation

Docs under `knowledge/` describe the design and mark what is implemented, partial or planned; [`knowledge/README.md`](knowledge/README.md) is the index and says how to edit them. Do not write a claim that the code does not back. When a ticket finishes, refresh the status labels it affects.

## Working with Claude Code

`.claude/skills/` holds skills for contributors: `hades-dev`, `hades-tickets`, `hades-security-invariants`, `hades-skill-authoring`, `hades-add-department` and `hades-license-policy`. `/next-ticket` finds the next unblocked ticket and starts it.
