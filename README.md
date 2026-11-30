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

Status is as of 2026-11-30 and is computed from the ticket files. **partial** means code exists and is being built, and may have only just started; the ticket and the package README list the gaps.

| Area                    | Status                                                                                         |
| ----------------------- | ---------------------------------------------------------------------------------------------- |
| Monorepo and tooling    | **implemented** (HV-001, HV-008)                                                               |
| Schemas and ports       | **implemented** (HV-003)                                                                       |
| Vault: crypto, storage  | **partial** (HV-011, HV-012, HV-013, HV-014, HV-015, HV-016, HV-017, HV-018)                   |
| Trust kernel (`vaultd`) | **partial** (HV-019, HV-020, HV-021, HV-022, HV-023, HV-024, HV-025, HV-026)                   |
| Agent runtime           | **partial** (HV-027, HV-028, HV-029, HV-030, HV-031, HV-036, HV-039)                           |
| Skills                  | **partial** (HV-040, HV-041, HV-042, HV-043, HV-044, HV-045)                                   |
| Company (`org`)         | **partial** (HV-047, HV-048, HV-049, HV-050, HV-051, HV-052, HV-053, HV-056, HV-058)           |
| Learning and memory     | **planned** (HV-070, HV-071, HV-072, HV-075, HV-076, HV-078)                                   |
| Department packs        | **planned** (HV-064, HV-065, HV-066, HV-082, HV-083, HV-087, HV-088, HV-095)                   |
| Finance and trading     | **planned** (HV-085, HV-091)                                                                   |
| CLI and console         | **planned** (HV-061, HV-062, HV-063)                                                           |
| Gate suites and demo    | **planned** (HV-046, HV-068, HV-081, HV-100, HV-107, HV-120)                                   |

What is simulated in v0.1: model calls in tests and gates are scripted or replayed, teacher agents are fake CLI fixtures, email and calendar connectors are mock-backed, market data is replayed from files and trading is paper only. What needs the outside world and is therefore not done: counsel's review of provider terms (HV-006), an external security review (HV-108), real accounting, bank, CRM, ads and broker connectors (HV-098), OS keychain backends (HV-113) and cross-OS CI verification (HV-069).

## Quick start

Available once the CLI lands (HV-061, HV-063). Until then there is no command to run the product. This section will cover installing the single-file bundle, creating a vault, saving the printed recovery key and running the offline demo.

## Development

Node 22 and npm are required.

```
npm ci
npm run check                       # format, lint, typecheck, test, license, tickets
npm run typecheck -- vault          # one package
npx vitest run packages/vault       # one package's tests
npm run tickets -- next             # unblocked tickets, p0 first
```

Start with [CONTRIBUTING.md](CONTRIBUTING.md) and the [dev setup runbook](knowledge/runbooks/dev-setup.md).

## Where things are

| Path          | What                                                                                   |
| ------------- | -------------------------------------------------------------------------------------- |
| `packages/`   | The code: schemas, vault, vaultd, runtime, skills, org, learning, packs, cli and others |
| `knowledge/`  | Survey, plan, architecture, decisions, policies, threat model, glossary, runbooks      |
| `tickets/`    | The build plan as tickets; [`INDEX.md`](tickets/INDEX.md) is generated                  |
| `.claude/`    | Skills, a reviewer agent and a command for working on this repository with Claude Code |
| `scripts/`    | Ticket tooling, license check, notices generator, build                                |

Start reading at [`knowledge/README.md`](knowledge/README.md).

## Security

Report vulnerabilities privately; see [SECURITY.md](SECURITY.md). There has been no external review.

## License

MIT. See [LICENSE](LICENSE). Third-party code keeps its own license; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and the [license and reuse policy](knowledge/policies/license-and-reuse.md).
