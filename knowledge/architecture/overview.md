# Architecture overview

hades-vault is a small TypeScript core in which almost everything else is a skill, an MCP server or a sidecar, and a separate process holds every key. It has **six layers** and **two processes**.

This document describes the design. Each capability carries a status as of 2026-12-01, recomputed from the ticket files that day (the page was first written on 2026-11-30), and it will be refreshed again at release:

- **implemented**: every ticket behind it is `done` (all acceptance criteria ticked, with a test or document).
- **partial**: at least one ticket is `done`, `partial` or `in-progress`. Read the ticket and the package README for the gaps.
- **planned**: nothing is built yet, or the work is blocked on something outside the repository.

`tickets/INDEX.md` is the live view.

## Two processes

| Process  | Holds                                                                              | Runs                                                                       |
| -------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `vaultd` | Every key and secret, the audit log, approval state, the signing keys it was given | The trust kernel and the approval console                                  |
| `hades`  | Handles (`hv-secret://...`) and expiring capability tokens, never key material     | The agent runtime, the company, skills, connectors and the `hades` command |

They talk through a versioned, schema-validated JSON API over a Unix socket (loopback with a bearer secret on Windows). The runtime asks `vaultd` for permission and for outbound network calls; it never receives a secret or a receipt. Tests can run `vaultd` in-process, which gives no isolation. See [ADR 0002](../adr/0002-two-processes.md).

```mermaid
flowchart TB
  user(("CEO"))
  subgraph vaultd["Process vaultd: trusted, holds every key"]
    L0["L0 Trust kernel: keystore, storage, audit chain, tokens, approvals, receipts, step-up, kill switch, egress broker, gateway, taint"]
    console["Approval console"]
  end
  subgraph hades["Process hades: holds handles and tokens only"]
    L5["L5 Interfaces: hades command, intake adapters, evals"]
    L2["L2 Company: departments, teams, SOP engine, learning, memory"]
    L3["L3 Skills and packs"]
    L1["L1 Runtime: agent loop, providers, router, MCP pool, built-in tools"]
    L4["L4 Connectors and domain engines: finance, trading"]
  end
  user --> console
  user --> L5
  L5 --> L2
  L2 --> L1
  L3 --> L1
  L1 --> L4
  L1 -- "tool calls, network" --> L0
  L4 -- "network only through egress" --> L0
  console --- L0
```

## Six layers

| Layer | Name                    | Packages                                                          | What it does                                                                                         |
| ----- | ----------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| L0    | Trust kernel            | `@hades/vault`, `@hades/vaultd`                                   | Keys, storage, secrets, audit chain, tokens, approvals, receipts, kill switch, egress, gateway       |
| L1    | Agent runtime           | `@hades/runtime`                                                  | Model providers, agent loop, router, cost, MCP pool, built-in tools, sandbox policy, event stream    |
| L2    | Company                 | `@hades/org`, `@hades/learning`, `@hades/memory`                  | Departments, employees, teams, charters, tickets, SOPs, budgets; traces, lessons, graduation; memory |
| L3    | Skills and packs        | `@hades/skills`, `@hades/packs`                                   | SKILL.md codec, scanner, signing, registry, loader; department packs of roles, SOPs and skills       |
| L4    | Connectors and engines  | `@hades/connectors`, `@hades/finance`, `@hades/trading`           | Connector SDK, double-entry ledger, paper trading engine                                             |
| L5    | Interfaces and adapters | `@hades/cli`, `@hades/console`, `@hades/adapters`, `@hades/evals` | `hades` command, approval console, coding-agent adapters and intake server, gates and demo           |

Contracts live in `@hades/schemas` and sit under every layer. The layering is how this repository is organised; the survey's original diagram is not reproduced.

## Packages and status

| Package             | What it does                                                                                  | Status                                                                                                                               |
| ------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `@hades/schemas`    | zod schemas and port interfaces; `canonicalJson`, `hashArgs`, ids, money, taint               | **implemented** (HV-003)                                                                                                             |
| `@hades/vault`      | Crypto, keystore, encrypted blobs, SQLite, secrets, scrubber, audit chain, facade             | **implemented** (HV-011, HV-012, HV-013, HV-014, HV-015, HV-016, HV-017, HV-018)                                                     |
| `@hades/vaultd`     | Tokens, approvals, receipts, step-up, kill switch, egress, gateway, taint, server, client     | **implemented** (HV-019, HV-020, HV-021, HV-022, HV-023, HV-024, HV-025, HV-026)                                                     |
| `@hades/runtime`    | Providers, agent loop, cost, router, MCP pool, built-in tools, sandbox, events, draft PRs     | **partial** (HV-027, HV-028, HV-029, HV-030, HV-031, HV-032, HV-033, HV-034, HV-035, HV-036, HV-037, HV-038, HV-039, HV-067)         |
| `@hades/skills`     | SKILL.md codec and validator, scanner, signing, registry, loader, evaluation harness          | **implemented** (HV-040, HV-041, HV-042, HV-043, HV-044, HV-045)                                                                     |
| `@hades/org`        | Org and work stores, departments, charters, router, HR, SOP engine, budgets, vetoes, sign-off | **implemented** (HV-047, HV-048, HV-049, HV-050, HV-051, HV-052, HV-053, HV-054, HV-055, HV-056, HV-057, HV-058)                     |
| `@hades/learning`   | Provider-terms gate, traces, reviewer, distiller, quarantine, promotion, graduation           | **implemented** (HV-005, HV-070, HV-071, HV-072, HV-073, HV-074, HV-075, HV-076, HV-077, HV-079, HV-080)                             |
| `@hades/memory`     | Working memory, episodic memory, knowledge graph, embedding interface                         | **implemented** (HV-078)                                                                                                             |
| `@hades/finance`    | Double-entry ledger, reports, close pack                                                      | **implemented** (HV-085, HV-086)                                                                                                     |
| `@hades/trading`    | Paper trading engine, scorecard, replay, paper clock; no live trading                         | **implemented** (HV-091, HV-092, HV-093, HV-105)                                                                                     |
| `@hades/connectors` | Connector SDK and conformance kit; mock-backed email and calendar                             | **partial** (HV-096, HV-097)                                                                                                         |
| `@hades/adapters`   | Coding-agent teacher adapters and the goal-intake MCP server                                  | **implemented** (HV-059, HV-060)                                                                                                     |
| `@hades/packs`      | Department packs: role templates, SOPs, skills, pipelines                                     | **partial** (HV-064, HV-065, HV-066, HV-082, HV-083, HV-084, HV-087, HV-088, HV-089, HV-090, HV-095, HV-101, HV-102, HV-103, HV-104) |
| `@hades/cli`        | The `hades` command, first-run experience, offline demo                                       | **partial** (HV-061, HV-063)                                                                                                         |
| `@hades/console`    | Local approval console served by `vaultd`                                                     | **partial** (HV-062)                                                                                                                 |
| `@hades/evals`      | Gate suites for P1 to P5 and the offline demo scenario                                        | **partial** (HV-046, HV-068, HV-081, HV-100, HV-107, HV-120)                                                                         |

Not built in this version, with the ticket that tracks each: OS keychain backends (HV-113, blocked), SQLCipher (HV-112, deferred), licensed market data (HV-094, blocked), real accounting, bank, CRM, ads and broker connectors (HV-098, blocked), document production sidecars (HV-099, deferred), weight training (HV-114, deferred), live trading (HV-116, blocked and out of scope for v0.1) and Sales and Support (HV-106, deferred).

## Technical choices

| Concern          | Choice                                                                                                                                                                                                                                              | Status                                       |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Core language    | TypeScript, strict, ESM only, on Node 22. Plain async and zod. No Effect, no Bun ([ADR 0001](../adr/0001-typescript-core.md))                                                                                                                       | **implemented** (HV-001)                     |
| Other languages  | Python, Go and Rust tools run as separate pinned sidecars through MCP or a CLI. None ships in v0.1                                                                                                                                                  | **implemented** (HV-083)                     |
| Storage          | One folder per vault: SQLite through `node:sqlite` (WAL, FTS5), an encrypted content-addressed blob store, a separate keystore ([ADR 0004](../adr/0004-node-sqlite-and-field-encryption.md))                                                        | **implemented** (HV-013, HV-014, HV-018)     |
| Encryption       | AES-256-GCM, HKDF, Argon2id passphrase key, printed recovery key, one independent key per domain. Secrets and business data are field-encrypted. Memory and knowledge text is stored unencrypted inside SQLite in v0.1, so use full-disk encryption | **implemented** (HV-011, HV-012, HV-014)     |
| Key wrapping     | Passphrase and recovery key. A `KeyWrapper` interface leaves room for OS keychains                                                                                                                                                                  | **partial** (HV-012, HV-113)                 |
| Vectors          | Embedding interface with a brute-force cosine fallback. An indexed vector store comes later                                                                                                                                                         | **implemented** (HV-078)                     |
| Process boundary | Versioned JSON over a Unix socket, or loopback with a bearer secret on Windows                                                                                                                                                                      | **implemented** (HV-026)                     |
| Models           | Provider interface with Anthropic Messages and OpenAI-compatible providers; scripted and replay providers for tests and gates                                                                                                                       | **partial** (HV-027, HV-028, HV-029, HV-030) |
| Tools            | Built-ins confined to workspace roots; MCP client pool for stdio servers; everything networked goes through the egress broker                                                                                                                       | **implemented** (HV-035, HV-036)             |
| Packaging        | One bundled file, `dist/hades.mjs`, built with esbuild, that runs on Node 22. No native binary, no signed pack tarballs                                                                                                                             | **planned** (HV-119)                         |
| Tests            | vitest and fast-check; scripted providers, fake clocks and fake ports; no network                                                                                                                                                                   | **implemented** (HV-001)                     |
| CI               | Format, lint, typecheck, tests, license and ticket checks on every push; macOS and Windows jobs do not block until verified                                                                                                                         | **partial** (HV-010, HV-069)                 |

## Safety rules built into the core

These are the [security invariants](../policies/security-invariants.md). The mechanisms are in the [trust kernel](trust-kernel.md).

- **Permissions only narrow.** The effective grant is the intersection of the user grant, the skill request, the seat authority, the ticket and the department ceiling, carried in an expiring token.
- **Every external write needs a receipt.** It is single-use and bound to a hash of the exact tool and arguments. The gateway mints and consumes it ([ADR 0005](../adr/0005-receipts-inside-the-gateway.md)).
- **Money, trading, credentials, cloud resources, publishing and irreversible actions need a human-approved card.** The card is restated from vault data, expires to deny and needs a presence check.
- **Trading is paper only** ([ADR 0006](../adr/0006-paper-only-trading.md)).
- **Skills are hash-pinned, signed and scanned.** Quarantined skills get no tools and no network.
- **Outside content taints the run.** A tainted run loses reserved classes, and a tool-less reader summarises hostile content first.
- **Execution is sandboxed when a sandbox exists.** Without one, every command asks first.

## Real and simulated in v0.1

| Area                                | Real                                   | Simulated or absent                                                                                    |
| ----------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Model calls in tests and gates      | Provider code and wire mapping         | Responses are scripted or replayed; gates test machinery, not model quality                            |
| Teacher (Claude Code, Codex, Qoder) | Process management in the adapters     | Tests use fake CLI fixtures; no teacher run is recorded for learning until counsel approves a provider |
| Connectors                          | The SDK and conformance kit            | Email and calendar are mock-backed; bank, CRM, ads and brokers need real sandbox accounts              |
| Market data and trading             | Paper engine, risk gate, scorecard     | Data is replayed from files; no broker adapter; no live orders                                         |
| Learning                            | Pipeline code                          | The gates run on synthetic runs, so they show the loop works, not that it learns on real work          |
| Security review                     | Internal adversarial review is planned | No external review has happened                                                                        |

## Where to read next

[Trust kernel](trust-kernel.md), [data flow](data-flow.md), [ports](ports.md), [threat model](../security/threat-model.md), [ADRs](../adr/README.md).
