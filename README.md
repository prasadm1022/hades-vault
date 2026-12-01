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

Status is as of 2026-12-01 (commit `12ced9d` and later) and is computed from the ticket files: **implemented** means every ticket behind it is `done`, each with tests or a document; **partial** means some are, and the ticket and the package README list the gaps; **planned** means nothing is built or the work is blocked on something outside the repository. **Implemented does not mean verified.** Nothing has run against a real model, and nothing has had an external security review.

| Area                              | Status                                                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Monorepo, tooling, license checks | **implemented** (HV-001, HV-002, HV-008)                                                                      |
| CI workflows                      | **partial** (HV-010): written, never run on hosted runners; macOS and Windows unverified (HV-069)             |
| Schemas and ports                 | **implemented** (HV-003)                                                                                      |
| Vault: crypto, storage            | **implemented** (HV-011 to HV-018)                                                                            |
| Trust kernel (`vaultd`)           | **implemented** (HV-019 to HV-026)                                                                            |
| Agent runtime                     | **partial** (HV-027 to HV-039, HV-067): every ticket is done except HV-027                                    |
| Skills                            | **implemented** (HV-040 to HV-045)                                                                            |
| Company (`org`)                   | **implemented** (HV-047 to HV-058)                                                                            |
| Learning and memory               | **implemented** (HV-005, HV-070 to HV-080), as library code; not yet wired into the `hades` command           |
| Finance and trading engines       | **implemented** (HV-085, HV-086, HV-091, HV-092, HV-093, HV-105): a ledger and a paper engine, no live orders |
| Department packs                  | **partial** (HV-064 to HV-066, HV-082 to HV-084, HV-087 to HV-090, HV-095, HV-101 to HV-104)                  |
| Connectors                        | **partial** (HV-096, HV-097): an SDK and mock-backed mail and calendar; real services are blocked (HV-098)    |
| Coding-agent adapters             | **implemented** (HV-059, HV-060): teacher process management and the goal-intake MCP server                   |
| CLI and console                   | **partial** (HV-061, HV-062, HV-063): the `hades` command and a server-rendered approval console              |
| Gate suites and demo              | **partial** (HV-046 done; HV-068, HV-081, HV-100, HV-107, HV-120 not started)                                 |

What is simulated in v0.1: model calls in tests, gates and the demo are scripted or replayed, teacher agents are fake CLI fixtures, email and calendar connectors are mock-backed, market data is replayed from files and trading is paper only. What needs the outside world and is therefore not done: counsel's review of provider terms (HV-006), an external security review (HV-108), real accounting, bank, CRM, ads and broker connectors (HV-098), OS keychain backends (HV-113) and cross-OS CI verification (HV-069). Nothing is released yet (HV-122).

## Quick start

There is no release to download yet. From a checkout, with Node 22:

```
npm ci
npm run build                 # writes dist/hades.mjs
node dist/hades.mjs --help
node dist/hades.mjs demo      # a scripted company, end to end, offline, in a throwaway vault
```

The demo needs no key and no network, uses a scripted model and a fast, test-strength key derivation with a public passphrase, and deletes its vault when it ends. It shows the machinery, not model quality. `hades init` creates a real vault and prints a **recovery key once**: read the [recovery key runbook](knowledge/runbooks/recovery-key.md) first. A real model has never been called, so `hades run` is not yet usable against one. The [dev setup runbook](knowledge/runbooks/dev-setup.md) has the details.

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
