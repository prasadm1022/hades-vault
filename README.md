# hades-vault

hades-vault is an open-source framework for running a small company of AI employees. You give a goal as CEO; the core turns it into a charter you confirm, routes it to departments, and teams plan and execute it with a fixed loop until you sign off. A separate vault process (`vaultd`) holds every key and gates every external action, so no agent can approve its own money or irreversible actions.

> **Status: pre-release, built in one autonomous pass.**
>
> - **No external security review has happened.** Do not treat this as production-ready or rely on it to protect anything you cannot afford to lose. The [threat model](knowledge/security/threat-model.md) lists what is not defended.
> - **Trading is paper only.** Nothing in this repository routes a live order.
> - **Gate suites run on scripted providers.** They test the machinery, not model quality. Connectors, market data and teacher agents are mock-backed or replayed.
> - **Not everything described here exists yet.** [`tickets/INDEX.md`](tickets/INDEX.md) is the live record of what is done, partial or planned.

## How the pieces fit

```mermaid
flowchart LR
  ceo(("You, as CEO"))
  agents["Claude Code, Codex, Qoder"]
  subgraph hades["hades process: holds handles and tokens, no keys"]
    company["Company: goals, charters, departments, teams, SOPs"]
    runtime["Runtime: agent loop, providers, tools"]
    learn["Learning: traces, lessons, skills"]
  end
  subgraph vaultd["vaultd process: holds every key"]
    gate["Gateway: tokens, approvals, receipts, kill switch"]
    egress["Egress broker"]
    vault["Vault: keys, secrets, audit chain"]
    console["Approval console"]
  end
  world["Web, APIs, files, MCP servers"]
  ceo --> console
  ceo --> company
  agents -- "drafts only" --> company
  company --> runtime
  runtime --> gate
  gate --> egress --> world
  gate --- vault
  runtime --> learn
  learn --> company
```

- **Goals and charters.** A goal becomes a charter that only you can confirm, in the console. Goals that arrive through a coding agent are drafts.
- **Departments and teams.** Thirteen departments arrive in three waves. A department head reuses a team or asks HR to staff one. Teams run brief, plan, build, verify, review, deliver and retro, with at most three fix rounds.
- **Employees.** Each has a brain (a model tier, memory, skills, strategy notes) and hands (tools reached only through the gateway, with a token that can only be narrowed).
- **Approvals.** Money, trading, credentials, cloud resources, publishing and irreversible actions always need a card you approve with a presence check. Cards expire to deny. A kill switch revokes every token at once.
- **Learning.** Runs are recorded and scrubbed, lessons are distilled into skills, and skills are tested in quarantine before they are shared. A task type moves from the external teacher to the employee's own model only after it passes held-out tests. Closed-provider runs are not recorded for learning until counsel approves that provider.

Read more: [architecture overview](knowledge/architecture/overview.md), [trust kernel](knowledge/architecture/trust-kernel.md), [operating model](knowledge/plan/operating-model.md).

## What works today

Status is as of 2026-12-03 and is computed from the ticket files: **implemented** means every ticket behind it is `done`, each with tests or a document; **partial** means some are, and the ticket and the package README list the gaps; **planned** means nothing is built or the work is blocked on something outside the repository. **Implemented does not mean verified.** Nothing has run against a real model, and nothing has had an external security review.

| Area                              | Status                                                                                                                                                                                                                                                                |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Monorepo, tooling, license checks | **implemented** (HV-001, HV-002, HV-008)                                                                                                                                                                                                                              |
| CI workflows                      | **partial** (HV-010): written, never run on hosted runners; macOS and Windows unverified (HV-069)                                                                                                                                                                     |
| Schemas and ports                 | **implemented** (HV-003)                                                                                                                                                                                                                                              |
| Vault: crypto, storage            | **implemented** (HV-011 to HV-018)                                                                                                                                                                                                                                    |
| Trust kernel (`vaultd`)           | **implemented** (HV-019 to HV-026)                                                                                                                                                                                                                                    |
| Agent runtime                     | **partial** (HV-027 to HV-039, HV-067): every ticket is done except HV-027, whose provider fixtures are hand-written; no live API has been called                                                                                                                     |
| Skills                            | **implemented** (HV-040 to HV-045), but no run loads a skill yet; a signing command and pack activation are deferred (HV-124)                                                                                                                                         |
| Company (`org`)                   | **implemented** (HV-047 to HV-058)                                                                                                                                                                                                                                    |
| Learning and memory               | **implemented** (HV-005, HV-070 to HV-080) and exercised by tests and the demo; `hades learn` shows traces and the recording switch                                                                                                                                   |
| Finance and trading engines       | **implemented** (HV-085, HV-086, HV-091 to HV-093, HV-105): a ledger and a paper engine, no live orders                                                                                                                                                               |
| Department packs                  | **partial** (HV-064 to HV-066, HV-082 to HV-084, HV-087 to HV-090, HV-095, HV-101, HV-103, HV-104): the marketing pack is partial (HV-102)                                                                                                                            |
| Connectors                        | **partial** (HV-096, HV-097): an SDK and mock-backed mail and calendar; real services are blocked (HV-098)                                                                                                                                                            |
| Coding-agent adapters             | **implemented** (HV-059, HV-060): teacher process management and the goal-intake MCP server, tested with fake CLIs                                                                                                                                                    |
| CLI and console                   | **implemented** (HV-061 to HV-063): the `hades` command and a server-rendered approval console                                                                                                                                                                        |
| Gate suites and demo              | **implemented** (HV-046, HV-068, HV-081, HV-100, HV-107, HV-120): scripted providers, so they test the machinery and not model quality                                                                                                                                |
| Security review                   | **partial** (HV-004, HV-110 done; HV-108 blocked): the threat model was checked against the code, and four internal adversarial passes found and fixed or recorded F1 to F24; the external review is blocked on an outside firm                                       |
| Documentation and release         | **partial**: user docs (HV-118) and the pre-release audit (HV-121) are done; the v0.1.0 tag, archive and notes (HV-122) are built but not published, and putting this work on the public default branch (HV-123) waits on a push that GitHub's push protection blocks |

What is simulated in v0.1: model calls in tests, gates and the demo are scripted or replayed, teacher agents are fake CLI fixtures, email and calendar connectors are mock-backed, market data is replayed from files and trading is paper only. What needs the outside world and is therefore not done: counsel's review of provider terms (HV-006), an external security review (HV-108), real accounting, bank, CRM, ads and broker connectors (HV-098), OS keychain backends (HV-113) and cross-OS CI verification (HV-069). The [simulated versus real](docs/simulated-vs-real.md) page has the full list.

## Quick start

There is no release to download yet. From a checkout, with Node 22 and git 2.38 or newer:

```
npm ci
npm run build                 # writes dist/hades.mjs
node dist/hades.mjs --help
node dist/hades.mjs demo      # a scripted company, end to end, offline, in a throwaway vault
```

The demo needs no key and no network, uses a scripted model and a fast, test-strength key derivation with a public passphrase, and deletes its vault when it ends. It shows the machinery, not model quality.

To try a real vault, with its own home so nothing touches your files:

```
export HADES_HOME=$(mktemp -d)
node dist/hades.mjs init --workspace ~/some-folder    # prints a recovery key ONCE
node dist/hades.mjs vault start --workspace ~/some-folder
node dist/hades.mjs goal "Launch a small landing page"
node dist/hades.mjs inbox                              # the card that asks you to confirm the charter
node dist/hades.mjs approve <card-id>                  # needs a person at a terminal, on purpose
node dist/hades.mjs status
node dist/hades.mjs vault stop
```

Read the [recovery key runbook](knowledge/runbooks/recovery-key.md) before you create a vault you care about. A real model has never been called, so `hades run` is not yet usable against one. The [user guide](docs/README.md) has the quick start in full and a reference for every command, and the [dev setup runbook](knowledge/runbooks/dev-setup.md) has the details for contributors.

## Development

Node 22 and npm are required.

```
npm ci
npm run check                       # format, lint, typecheck, test, license, secrets, tickets
npm run typecheck -- vault          # one package
npx vitest run packages/vault       # one package's tests
npm run tickets -- next             # unblocked tickets, p0 first
```

Start with [CONTRIBUTING.md](CONTRIBUTING.md) and the [dev setup runbook](knowledge/runbooks/dev-setup.md).

## Where things are

| Path         | What                                                                                    |
| ------------ | --------------------------------------------------------------------------------------- |
| `packages/`  | The code: schemas, vault, vaultd, runtime, skills, org, learning, packs, cli and others |
| `knowledge/` | Survey, plan, architecture, decisions, policies, threat model, glossary, runbooks       |
| `tickets/`   | The build plan as tickets; [`INDEX.md`](tickets/INDEX.md) is generated                  |
| `.claude/`   | Skills, a reviewer agent and a command for working on this repository with Claude Code  |
| `scripts/`   | Ticket tooling, license check, notices generator, build                                 |

Start reading at [`knowledge/README.md`](knowledge/README.md).

## Security

Report vulnerabilities privately; see [SECURITY.md](SECURITY.md). There has been no external review.

## License

MIT. See [LICENSE](LICENSE). Third-party code keeps its own license; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and the [license and reuse policy](knowledge/policies/license-and-reuse.md).
