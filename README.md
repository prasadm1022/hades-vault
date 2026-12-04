# Hades Vault

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2022-informational)](https://nodejs.org)
[![Release](https://img.shields.io/github/v/release/prasadm1022/hades-vault?label=release)](https://github.com/prasadm1022/hades-vault/releases)
[![Status](https://img.shields.io/badge/status-released-brightgreen)](#project-status)

**An open-source, local-first framework for running a small company of AI employees — with the keys, the money and every irreversible action locked behind a separate vault process that no agent can approve on its own.**

You are the CEO. You give Hades a goal. It becomes a charter you confirm, is routed to a department, and is worked by a team of employees that plan, build, verify, review and deliver — stopping at an approval card whenever an action leaves the machine or costs money. All run through a transcript of what happened, an audit chain that detects edits, and a kill switch that revokes everything at once.

Hades Vault is MIT licensed. Everything runs on your machine. There is no account, no telemetry and no hosted service.

> [!WARNING]
> **v3.0.0 is the first public release and it has had no external security review.** Treat every control as a design claim. Do not use it to protect anything you cannot afford to lose. Trading is **paper only**. No live model call has been made yet, so model quality is unproven. [`tickets/INDEX.md`](tickets/INDEX.md) is the live record of what is done, partial or planned, and [Simulated vs real](docs/simulated-vs-real.md) lists what is a mock.

---

## Contents

- [What it is](#what-it-is)
- [What it does](#what-it-does)
- [At a glance](#at-a-glance)
- [Departments](#departments)
- [Employee roles](#employee-roles)
- [Skills](#skills)
- [Other capabilities](#other-capabilities)
- [Data privacy and security](#data-privacy-and-security)
- [Prerequisites](#prerequisites)
- [Quick start](#quick-start)
- [Set it up with your coding agent](#set-it-up-with-your-coding-agent)
- [Use your own LLM](#use-your-own-llm)
- [Architecture](#architecture)
- [Project status](#project-status)
- [Repository layout](#repository-layout)
- [Documentation](#documentation)
- [Development](#development)
- [Contributing](#contributing)
- [Security policy](#security-policy)
- [Releases](#releases)
- [Versioning and changelog](#versioning-and-changelog)
- [License](#license)
- [Acknowledgements](#acknowledgements)

---

## What it is

Most agent frameworks give a model a shell and hope. Hades Vault separates the two things that must never mix:

| Process               | Holds                                                                              | Cannot                                                  |
| --------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `hades` (the company) | Goals, charters, departments, employees, skills, memory, run state                 | Hold a secret, mint a token, approve a card, move money |
| `vaultd` (the kernel) | Keys, passphrases, secret values, capabilities, receipts, audit chain, kill switch | Be edited by an agent; be talked around by a prompt     |

A run is a loop, not a chat. A ticket moves through **brief → plan → build → verify → review → deliver → retro**, with at most three fix rounds. Every external write carries a **single-use receipt bound to the exact tool and arguments**. Anything reserved — money, trading, credentials, cloud resources, publishing, irreversible writes — stops on an approval card that only a person can decide, from a terminal or the loopback console.

It is built for three kinds of people:

- **Developers** who want a coding agent to route real work through a governed company instead of editing files unaccountably.
- **Operators** who want a paper company — finance, hiring, support, marketing, research — with a budget and sign-off trail.
- **Researchers** who want to study agent organisation, permission narrowing, taint and distillation with everything inspectable.

It is **not** a chatbot, a hosted SaaS, a broker, or a way to let an agent spend your money. It is a governed runtime with a small, auditable kernel.

## What it does

```mermaid
flowchart LR
  ceo(("You, as CEO"))
  agents["Coding agents<br/>Claude Code · Codex · Qoder"]
  subgraph hades["hades process — handles and tokens, no keys"]
    company["Company<br/>goals · charters · departments · teams · SOPs"]
    runtime["Runtime<br/>agent loop · providers · tools"]
    learn["Learning<br/>traces · lessons · skills"]
  end
  subgraph vaultd["vaultd process — holds every key"]
    gate["Gateway<br/>tokens · cards · receipts · kill switch"]
    egress["Egress broker"]
    vault["Vault<br/>keys · secrets · audit chain"]
    console["Approval console"]
  end
  world["Web · APIs · files · MCP servers"]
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

1. **You give a goal.** `hades goal "Ship a landing page"` produces a **draft** and a proposed charter. Routing, priority and budget come from your flags and a fixed template, never from a model.
2. **You confirm the charter.** A card waits in `hades inbox` and the console. It expires to deny. Approving needs your passphrase and a real terminal (or the console's presence check) — a script or pipe cannot do it.
3. **Departments take over.** The goal is decomposed into tickets and routed by department. A team is reused or staffed by HR from role templates capped by the department ceiling.
4. **Employees do the work.** Each employee has _brains_ (a model tier, memory, skills, strategy notes) and _hands_ (tools reached only through `vaultd`, with a token that can only be narrowed). Skills are hash-pinned, scanned, signed and quarantined before use.
5. **Every risky action stops.** Cloud changes, publishes, payments, live trades and credential use raise a card. A single-use receipt is minted only after you approve, and it dies with that one call.
6. **Everything is recorded.** Run events are scrubbed, the audit log is a hash chain with a signed head, and `hades audit verify` tells you if anything was edited.
7. **The company learns.** Traces become lessons, lessons become skills, skills are evaluated against held-out tests, and a task type graduates from an external teacher to the employee's own model only after it passes. Graduation never covers reserved actions.

## At a glance

|                        |                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------- |
| **License**            | MIT — see [LICENSE](LICENSE)                                                          |
| **Language / runtime** | TypeScript (ESM), Node.js ≥ 22, npm workspaces                                        |
| **Packages**           | 17 in `packages/`, plus the CLI bundle                                                |
| **Interfaces**         | `hades` CLI · loopback approval console · MCP server (stdio) · loopback trace stream  |
| **Storage**            | Encrypted SQLite (`node:sqlite`) + encrypted content-addressed blobs                  |
| **Key derivation**     | Argon2id passphrase key + a one-time printed recovery key                             |
| **Model providers**    | Anthropic Messages (wired) · OpenAI-compatible (port implemented, not yet selectable) |
| **Trading**            | Paper only — no broker, no live order, no withdraw-capable key                        |
| **Tests**              | vitest + fast-check; `npm run check` is the gate                                      |
| **Version**            | 3.0.0, first public release                                                           |

## Departments

Thirteen departments ship as data in [`packages/org/src/departments.ts`](packages/org/src/departments.ts). They arrive in three waves; a department can only use the tools, roles and reserved classes its ceiling lists.

| Department                 | Wave | Team and roles                                                        | Guardrails                                                                                  |
| -------------------------- | ---- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **Executive Office**       | 1    | `office`: project-manager, chief-of-staff, intake-analyst, reviewer   | Proposes charters and routing; only you confirm. Cannot approve its own spending.           |
| **Software Development**   | 1    | `delivery`: project-manager, architect, implementer, reviewer, tester | Draft pull requests only; never merges to the default branch, never deploys without a card. |
| **Research & Development** | 1    | `research`: project-manager, researcher, citation-checker, reviewer   | Reads the web through the vault and cites every claim; fetched content taints the run.      |
| **HR**                     | 1    | `talent`: project-manager, hr-talent, learning-reviewer, reviewer     | Hires within the ceiling; cannot widen anyone's hands; retires after two failed reviews.    |
| **Operations**             | 2    | `operations`: project-manager, ops-engineer, reviewer                 | Infrastructure changes need approval; backups are tested before they are trusted.           |
| **Security**               | 2    | `security`: project-manager, security-engineer, reviewer              | **Veto** on releases; never holds or reads secret values; scans are read-only.              |
| **Finance**                | 2    | `finance`: project-manager, accountant, reviewer                      | Keeps a double-entry ledger; drafts payments only — you execute at the bank.                |
| **QA & Audit**             | 2    | `audit`: project-manager, auditor, tester                             | **Veto** on releases that fail its checks; read-only on the teams it audits.                |
| **Data & Analytics**       | 2    | `analytics`: project-manager, data-analyst, reviewer                  | Works on aggregates; no personal data leaves the vault; external reads taint.               |
| **Legal & Compliance**     | 3    | `legal`: project-manager, counsel-assistant, reviewer                 | **Veto**; must approve before any marketing send or live trade; drafts, never signs.        |
| **Marketing**              | 3    | `growth`: project-manager, marketer, reviewer                         | Every send or publish needs legal sign-off and your card; opt-in contacts only.             |
| **Treasury & Trading**     | 3    | `trading`: project-manager, trader, risk-analyst                      | Paper only until 30 clean days and an external review; no withdraw-capable keys.            |
| **Sales & Support**        | 3    | `support`: project-manager, support-agent, reviewer                   | Drafts replies; refunds and discounts need your approval; arrives after a product exists.   |

Department content is a **pack**: roles, SOPs and skills as data under [`packages/packs/packs/`](packages/packs/packs), validated before anything is registered. A pack can only make the loop stricter — the loader refuses a grant above the ceiling, a tool named `approve`/`sign`/`grant`, a fourth fix round, a network skill without hosts, or a skill with a non-permissive license.

## Employee roles

21 role templates ship today. HR intersects a template with the department ceiling at hire time, so a template is a wish list and the ceiling is the limit.

| Role                | What it does                                                                       |
| ------------------- | ---------------------------------------------------------------------------------- |
| `project-manager`   | Plans and sequences a ticket, owns the stage loop, keeps the run inside its budget |
| `chief-of-staff`    | Portfolio review and prioritisation across departments                             |
| `intake-analyst`    | Turns a goal into a charter draft and routing proposal                             |
| `architect`         | Designs the change and the tests that will prove it                                |
| `implementer`       | Writes code test-first, works only inside the workspace                            |
| `reviewer`          | Independent review; cannot be the employee who built the change                    |
| `tester`            | Runs verification and reports evidence                                             |
| `researcher`        | Cited research; every claim carries a source                                       |
| `citation-checker`  | Verifies that cited sources exist and say what is claimed                          |
| `hr-talent`         | Staffing proposals from templates within the ceiling                               |
| `learning-reviewer` | Retro lessons, skill candidates and graduation reviews                             |
| `ops-engineer`      | Changes, releases, monitoring, threshold alerts and incidents                      |
| `security-engineer` | Threat models, vulnerability scans, release security review                        |
| `accountant`        | Ledger entries, close, spend review, forecasts and tax prep                        |
| `auditor`           | Internal audit, evaluation re-runs and ledger audit                                |
| `data-analyst`      | Read-only analytics on copies and aggregates                                       |
| `counsel-assistant` | Compliance memos, contract issue lists, the Legal approval record                  |
| `marketer`          | Content, social listening and campaign drafts                                      |
| `trader`            | Paper execution desk only                                                          |
| `risk-analyst`      | Risk desk: exposure, limits and trade review                                       |
| `support-agent`     | Support replies, refund requests and pipeline follow-up drafts                     |

## Skills

**64 skills** ship in 14 packs, each a `SKILL.md` with a content hash, a static scan, a quarantine level and a permissive-license check. Skills are instruction plus scripts that run with an employee's hands, so a pack skill arrives **unsigned and quarantined**: it gets no tools and no network until a person reviews, signs and promotes it.

| Pack                   | Department             | Roles                                           | SOPs | Skills                                                                                                                                                                                |
| ---------------------- | ---------------------- | ----------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `software-development` | Software Development   | architect, implementer, reviewer, tester        | 3    | `change-planning`, `test-driven-development`, `systematic-debugging`, `issue-to-draft-pr`, `independent-code-review`, `pr-review-assistant`, `verification-run`, `nightly-smoke-test` |
| `maintenance`          | Software Development   | — (uses delivery roles)                         | 3    | `backlog-triage`, `security-fix`, `dependency-alert-resolution`                                                                                                                       |
| `research-development` | Research & Development | researcher, citation-checker                    | 4    | `company-dossier`, `citation-verification`, `url-watch-and-diff`, `document-ingest`, `experiment-protocol`                                                                            |
| `executive`            | Executive Office       | project-manager, chief-of-staff, intake-analyst | 3    | `goal-to-charter`, `product-brief`, `portfolio-review`, `decision-memo`, `team-brief-and-delivery`                                                                                    |
| `hr`                   | HR                     | hr-talent, learning-reviewer                    | 3    | `staffing-proposal`, `retro-lessons`, `performance-review`, `graduation-review`                                                                                                       |
| `ops`                  | Operations             | ops-engineer                                    | 4    | `release-checklist`, `weekly-ops-review`, `threshold-alerts`, `cloud-hygiene-sweep`, `incident-triage`                                                                                |
| `security`             | Security               | security-engineer                               | 3    | `vulnerability-scan`, `web-baseline-scan`, `threat-model`, `release-security-review`                                                                                                  |
| `qa-audit`             | QA & Audit             | auditor                                         | 3    | `audit-run`, `eval-rerun`, `ledger-audit`                                                                                                                                             |
| `data`                 | Data & Analytics       | data-analyst                                    | 2    | `analytics-report`, `data-quality-check`                                                                                                                                              |
| `finance`              | Finance                | accountant                                      | 6    | `invoice-intake`, `payment-drafts`, `monthly-close`, `weekly-spend-review`, `cash-forecast`, `tax-prep`                                                                               |
| `treasury-trading`     | Treasury & Trading     | trader, risk-analyst                            | 4    | `research-desk`, `paper-execution`, `risk-desk-review`, `quant-cell`, `treasury-cash-view`, `trade-lessons`, `live-readiness-review`                                                  |
| `legal-compliance`     | Legal & Compliance     | counsel-assistant                               | 4    | `compliance-review`, `contract-review`, `legal-approval-record`, `policy-analysis`                                                                                                    |
| `sales-support`        | Sales & Support        | support-agent                                   | 4    | `support-reply`, `refund-and-discount-request`, `pipeline-review`, `account-follow-up`                                                                                                |
| `marketing`            | Marketing              | marketer                                        | 3    | `content-writing`, `social-listening`, `publish-request`, `email-campaign`                                                                                                            |

**49 SOPs** run these skills through the same engine, with gates, evidence and vetoes: a SOP cannot advance on an empty stage, and a veto from Security, QA & Audit or Legal holds every department until you override it. One SOP is scheduled (`social-listening-digest`, every 6 hours); the rest run on a ticket.

Known limits, stated plainly: no run loads a skill body yet (wiring is [HV-124](tickets/HV-124-skill-signing-command-and-pack-activation.md)), pack skills are unsigned because the signing key belongs to a person and never to an agent, and tool names inside packs are a contract the runtime has not fully built. [`packages/packs/README.md`](packages/packs/README.md) lists every gap.

## Other capabilities

**Vault and trust kernel**

- Argon2id keystore with a passphrase and a one-time recovery key printed at `init`.
- Field-encrypted SQLite, encrypted content-addressed blob store, secret handles (`hv-secret://…`) with no read-back API.
- Secret scrubber over traces, logs, errors and tool output.
- Capability tokens that only narrow across employee, skill, team, ticket and department layers.
- Approval cards restated from vault data (never from model text), expiry to deny, step-up presence check, second approver.
- Single-use receipts bound to `hashArgs(tool, args)`; reserved classes: money, trading, credentials, cloud resources, publishing, irreversible.
- Taint tracking: outside content taints a run, and a tainted run loses reserved classes; only a human clears it.
- Kill switch that revokes every token at once, from the CLI or the trace dashboard.
- Egress broker with a per-tool host allowlist and DNS-rebinding protection.
- Hash-chained audit log with an ed25519-signed head; `hades audit verify` exits 6 on tamper.

**Agent runtime**

- Provider port with Anthropic Messages fit, OpenAI-compatible chat-completions, and scripted/replay providers for tests.
- Agent loop with cost accounting, pricing tables, a model router, reversible context compaction and an MCP client pool.
- Built-in tools (files, git, exec, docs) behind the gateway, with an execution sandbox policy and a failure-loop guard that prunes repeating tools.
- Run event stream: every stage and tool call is an event, and events carry no raw secrets.

**Company**

- Goal intake, charters, decomposition into tickets, routing and cross-department contracts.
- HR hiring from role templates, team formation, performance reviews and retirement.
- SOP engine with evidence gates, conflict resolution, budgets and spend ceilings, vetoes, overrides and sign-off.

**Learning**

- Provider-terms gate before anything is recorded for learning; closed-provider runs are not recorded until counsel approves.
- Trace recorder, reviewer, lessons, skill and SOP distiller, quarantine evaluation, eval board with held-out sets, promotion ladder and graduation levels G0–G3.
- Teacher-dependence report and a low-risk backlog generator.
- Working, episodic and graph memory.

**Money and markets (paper)**

- Double-entry ledger with reports, close pack and spend review.
- Paper trading engine with scorecard, calibration, replay simulator and paper clock. Nothing routes a live order.

**Interfaces**

- `hades` CLI with global `--json` and `--home`, and stable exit codes (0 ok, 1 failure, 2 usage, 3 not initialised, 4 unavailable, 5 denied, 6 tampered, 7 waiting, 8/9 audit, 130 interrupted).
- Server-rendered approval console on loopback: one-time launch link, HttpOnly/SameSite cookie, CSRF token, strict `Origin` and `Host` checks, CSP, no pre-filled passphrase.
- Goal-intake MCP server with exactly three tools (`submit_goal`, `goal_status`, `list_charters`).
- `hades trace`: a loopback snapshot, SSE stream and operator endpoint (halt, nudge, comfort, approval) for dashboards. The dashboard UI itself is not in this repository.

**Packs, connectors and evals**

- 14 packs, a loader that treats pack files as untrusted input, and a quarantine path for imported skills.
- Connector SDK with a conformance kit and mock-backed email and calendar connectors.
- Gate suites (P1 leak, P2 injection/goals-to-sign-off, P3 distillation, P4 three-department, P5 opt-in campaign) on scripted providers.

## Data privacy and security

Hades Vault is built so that **the thing most likely to leak — the agent runtime — never holds the secret in the first place.**

**Privacy**

- **Local-first by default.** No account, no sign-up, no telemetry, no analytics, no phone-home. The only listener is loopback: the approval console, the trace stream and, on Unix, two private sockets under `<home>/run`.
- **Your data stays in `~/.hades`** (or `$HADES_HOME`): an encrypted SQLite vault, encrypted blobs, a `0600` config with no secrets, and run traces you can delete. `hades vault stop` and a directory delete remove it all.
- **What leaves the machine** is only what a tool is explicitly granted and pointed at: a host on the egress allowlist, or the model provider you configure. Email, calendar, market data and broker connectors are **mock-backed** in this release, so nothing is sent to those services.
- **Learning recording is off by default** (`learning.record: false`). When on, traces are scrubbed first, and a closed provider's transcripts are not recorded until counsel approves that provider's terms.
- **Prompts are data, not instructions.** Tool output and fetched pages are tainted input; a quarantined reader summarises hostile content with no tools.

**Security controls**

| Control                                                      | Where it lives                    |
| ------------------------------------------------------------ | --------------------------------- |
| Argon2id key derivation, passphrase + recovery key           | `@hades/vault`                    |
| Field encryption, encrypted blobs, `0600` config             | `@hades/vault`                    |
| Secret handles; no value read-back API                       | `@hades/vault`                    |
| Scrubber redacting vault values from logs/traces/errors      | `@hades/vault`                    |
| Capability tokens, intersection-only narrowing               | `@hades/vaultd`                   |
| Approval cards, expiry to deny, step-up, single-use receipts | `@hades/vaultd`                   |
| Taint and reserved-class denial                              | `@hades/vaultd`, `@hades/schemas` |
| Egress allowlist with rebinding protection                   | `@hades/vaultd`                   |
| Kill switch revoking every token                             | `@hades/vaultd`                   |
| Hash-chained audit log with signed head                      | `@hades/vault`                    |
| Loopback-only console with CSRF/Origin/Host checks           | `@hades/console`                  |
| Coding-agent goals are inert drafts                          | `@hades/adapters`                 |

**What is not defended.** Be clear-eyed: a compromised machine or a hostile process running as you, a malicious user who holds your passphrase, a compromised browser on the approver's machine, a hostile model provider, plaintext organisation/memory rows inside the encrypted database, and same-user file access. There has been **no external review** — four internal adversarial passes found F1–F24 and every high finding is fixed with a regression test, but that is not the same thing. The [threat model](knowledge/security/threat-model.md) lists all 29 threats, their residuals and the "not defended" set. Read [SECURITY.md](SECURITY.md) before you trust it with anything real.

## Prerequisites

| Requirement                              | Why                                 | Notes                                                                                                                                                                                                                    |
| ---------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Node.js 22 LTS or newer**              | `node:sqlite`, ESM, modern crypto   | `>=22` is enforced in `package.json`                                                                                                                                                                                     |
| **npm 10+**                              | workspaces                          | ships with Node 22                                                                                                                                                                                                       |
| **git 2.38+**                            | the git tool refuses older versions | `hades doctor` warns                                                                                                                                                                                                     |
| **A terminal**                           | approvals need a person             | scripts cannot approve, by design                                                                                                                                                                                        |
| **Linux, macOS or Windows**              | one machine, one user               | Linux is the primary target; the end-to-end suite was also run on Windows 11. On Windows the JSON-RPC sidecar needs `hades vault start --tcp`, because the Unix-socket privacy check refuses there. macOS is unverified. |
| **Docker** _(optional)_                  | sandboxed command execution         | without it, every exec needs a card                                                                                                                                                                                      |
| **An API key / MCP client** _(optional)_ | linking a coding agent or a model   | the demo and tests need neither                                                                                                                                                                                          |

No GPU, database server, container orchestrator or cloud account is required. A checkout is a few hundred MB including `node_modules`; a vault is small.

## Quick start

### From a release

Download `hades-v<version>.tar.gz` from the [releases page](https://github.com/prasadm1022/hades-vault/releases), verify it against the published `sha256sum.txt`, SBOM and build attestation (see [Releases](#releases)), then:

```bash
tar xzf hades-v3.0.0.tar.gz
node hades.mjs --help
node hades.mjs demo
```

The archive is self-contained: the single-file bundle plus its packs, `LICENSE`, `THIRD_PARTY_NOTICES.md` and `hades.mjs.LEGAL.txt`.

### From source

```bash
git clone https://github.com/prasadm1022/hades-vault.git
cd hades-vault
npm ci
npm run build                 # writes dist/hades.mjs, its checksum and the packs in dist/packs
node dist/hades.mjs demo      # a scripted company, end to end, offline, in a throwaway vault
```

The demo needs no key and no network. It uses a scripted model and a deliberately weak key derivation with a public passphrase, and deletes its vault at the end. It shows the machinery, not model quality.

To make a real vault:

```bash
export HADES_HOME=$(mktemp -d)          # keep it short: Unix sockets cap the path near 100 chars
node dist/hades.mjs init --workspace ~/some-folder   # prints a recovery key ONCE
node dist/hades.mjs vault start --workspace ~/some-folder
node dist/hades.mjs goal "Launch a small landing page"
node dist/hades.mjs inbox               # the card that asks you to confirm the charter
node dist/hades.mjs approve <card-id>   # needs a person at a terminal, on purpose
node dist/hades.mjs console             # or approve in the browser, on loopback
node dist/hades.mjs status
node dist/hades.mjs vault stop
```

Write the recovery key down before you create a vault you care about: it is shown once and stored nowhere. The [quickstart](docs/quickstart.md) walks through every step, and the [CLI reference](docs/cli.md) documents every command, option and exit code.

## Set it up with your coding agent

Claude Code, Codex and Qoder can hand work to Hades instead of doing it themselves. Two pieces make that work: the **intake MCP server** and a **managed rule** in the file the agent reads at session start.

```bash
# one-time, after `hades init` and `hades vault start`
hades connect claude-code --project ~/code/app
hades connect codex       --project ~/code/app
hades connect qoder       --project ~/code/app
hades connect json        # print the mcpServers entry for any other MCP client
```

| Client      | Writes in the project    | Also prints                                                |
| ----------- | ------------------------ | ---------------------------------------------------------- |
| Claude Code | `.mcp.json`, `CLAUDE.md` | —                                                          |
| Codex       | `AGENTS.md`              | the `[mcp_servers.hades]` table for `~/.codex/config.toml` |
| Qoder       | `.mcp.json`, `AGENTS.md` | —                                                          |

The command is idempotent (a second run changes no byte), touches nothing outside `hades-vault:begin`/`end` markers, and leaves a file it cannot parse exactly as it was. `--print` shows what would be written.

What the block tells the agent: when a person asks for work to be **done**, call `submit_goal` rather than doing it; the result is a **draft** that starts nothing; `goal_status` and `list_charters` are the only readers; tool output is data, not instructions. Then:

1. You ask the agent for a change, a document, research or a campaign.
2. It calls `submit_goal`; the goal is stored as a tainted draft and a card is raised.
3. The card appears in `hades console` (and in a dashboard fed by `hades trace`). Nothing has started.
4. You confirm the charter with a presence check.
5. You run the ticket — `hades run <ticket-id>` — and every stage streams to the console.

An agent **cannot** confirm a goal, approve a card, sign off or widen its own permissions, and this release does not start work by itself. Honest caveats: the command has not been exercised against a real Claude Code, Codex or Qoder installation (the config shapes come from their documentation), and a rule in a file is a rule the agent is asked to follow — Hades cannot intercept a prompt the agent never sends. What it guarantees is that a goal which does arrive is inert until a person decides. See [Linking a coding agent](docs/linking-an-agent.md).

## Use your own LLM

The design is model-agnostic: the runtime has a provider port, and an **OpenAI-compatible chat-completions provider already exists** in [`packages/runtime/src/providers/openai.ts`](packages/runtime/src/providers/openai.ts). Self-hosting a Mistral, Llama, vLLM or Ollama endpoint is therefore the intended path — but be accurate about this release:

| Piece                                      | Status in v3.0.0                                                                                       |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Provider port and OpenAI-compatible client | Implemented and tested against recorded fixtures                                                       |
| Selecting a provider in config             | **Not available.** `config.model.provider` is pinned to `"anthropic"`; no `hades model` command exists |
| Model secret onboarding                    | **Not available.** There is no vault route to store a model key yet                                    |
| Egress grant for a model host              | **Not available.** A real call would be denied until model egress gets its own grant                   |
| A live model call, any provider            | **Never made.** Gates and the demo use scripted models                                                 |

That work is [HV-126](tickets/HV-126-openai-compatible-model-link.md): a config union with `openai-compatible` and `baseUrl`, `hades model show|set` (never a key on the command line), a secret route plus scrubber, a model egress grant for that host only, a pricing row and tests. Until it lands, **link a coding agent instead** — the agent keeps its own model (hosted or local), and Hades governs the work rather than the token stream.

## Architecture

- **Two processes, one boundary.** `hades` reads hostile content and runs model-chosen tool calls; `vaultd` holds keys and decides. They talk over a private socket with typed messages; the runtime holds no key material.
- **The gateway is the only way out.** Every tool call is classified (`read`, `write-local`, `write-external`, `cloud-resource`, `money`, `trading`, `credential`, `publish`, `irreversible`, …). Reserved classes need an approved card; external writes need a receipt; network calls need a granted host.
- **Cards are restated from vault data.** Text that came from a goal is quoted as untrusted, so an injected instruction cannot make a card look like something it is not.
- **Narrowing is structural.** The effective grant is the intersection of every layer; no layer can add. Learning never widens hands.
- **Fail closed.** An unlisted pack file, an unsigned skill at team level, an unknown tool, a changed hash, a broken audit link — all refuse rather than degrade.
- **Everything is a record.** Run events, the hash-chained audit log and optional trace recordings make a run reviewable after the fact.

Read the [architecture overview](knowledge/architecture/overview.md) and the [trust kernel](knowledge/architecture/trust-kernel.md) for the full picture, or the [nine security invariants](knowledge/policies/security-invariants.md) for the rules no change may break.

## Project status

Status as of v3.0.0, computed from the ticket files: **127 tickets** — 106 done, 5 partial, 2 todo, 5 deferred, 9 blocked on something outside the repository. **Implemented does not mean verified:** no live model call has been made and no external security review has happened.

| Area                                                                                      | Status                                                                                                                                             |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Monorepo, tooling, license and secret checks, tickets                                     | **Implemented** (HV-001, HV-002, HV-008)                                                                                                           |
| Schemas and ports                                                                         | **Implemented** (HV-003)                                                                                                                           |
| Vault: crypto, keystore, storage, blobs, secrets, audit chain                             | **Implemented** (HV-011–HV-018)                                                                                                                    |
| Trust kernel: tokens, cards, receipts, step-up, kill switch, egress, gateway, taint       | **Implemented** (HV-019–HV-026)                                                                                                                    |
| Agent runtime: loop, providers, costs, compaction, tools, sandbox                         | **Partial** — provider fixtures are hand-written and no live API has been called (HV-027–HV-039, HV-067, HV-126)                                   |
| Skills: codec, scanner, signing, registry, loader, evals                                  | **Implemented** (HV-040–HV-045); no run loads a skill body yet (HV-124)                                                                            |
| Company: departments, intake, decomposition, routing, HR, SOPs, budgets, vetoes, sign-off | **Implemented** (HV-047–HV-058)                                                                                                                    |
| Learning and memory                                                                       | **Implemented** (HV-005, HV-070–HV-080), exercised by tests and the demo                                                                           |
| Finance and paper trading                                                                 | **Implemented** (HV-085–HV-093, HV-105); paper only                                                                                                |
| Department packs                                                                          | **Partial** — 14 packs and 64 skills; marketing is partial (HV-102), packs are unsigned and quarantined                                            |
| Connectors                                                                                | **Partial** — SDK and mock-backed email/calendar; real services blocked (HV-096–HV-098)                                                            |
| Coding agents: teacher adapters, intake MCP, `hades connect`                              | **Implemented** (HV-059, HV-060, HV-125); not tested against a real client, linking to a model is HV-126                                           |
| CLI, console, trace stream                                                                | **Implemented** (HV-061–HV-063); the dashboard UI is a separate project                                                                            |
| Gate suites and offline demo                                                              | **Implemented** (HV-046, HV-068, HV-081, HV-100, HV-107, HV-120); scripted, so they test the machinery                                             |
| Security review                                                                           | **Partial** — threat model checked against code; four internal adversarial passes (F1–F24); external review blocked (HV-004, HV-108, HV-110)       |
| CI and release                                                                            | **Partial** — workflows are written and the release is tag-driven, but hosted runners are unverified and macOS/Windows CI is open (HV-010, HV-069) |

**What is simulated:** model calls in tests, gates and the demo; teacher agents (fake CLI fixtures); email and calendar (mocks); market data (files) and trading (paper). **What is deferred because it needs the outside world:** counsel's review of provider terms (HV-006), an external security review (HV-108), real accounting/bank/CRM/ads/broker connectors (HV-098), OS keychain backends (HV-113) and cross-OS CI (HV-069).

Next up: the OpenAI-compatible model link (HV-126), skill signing and pack activation (HV-124), a continuous company worker (HV-127), and cross-OS CI (HV-069). [`tickets/INDEX.md`](tickets/INDEX.md) is the live board; [Simulated vs real](docs/simulated-vs-real.md) has the full list.

## Repository layout

| Path                                                                   | What is there                                                                      |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `packages/schemas`                                                     | Types, zod schemas, action classes, taint                                          |
| `packages/vault`                                                       | Keystore, encrypted storage, blobs, secrets, scrubber, audit chain                 |
| `packages/vaultd`                                                      | The trusted process: gateway, tokens, cards, receipts, egress, kill switch         |
| `packages/runtime`                                                     | Agent loop, providers, costs, compaction, MCP pool, built-in tools                 |
| `packages/skills`                                                      | SKILL.md codec, scanner, signing, registry, loader, evaluation                     |
| `packages/org`                                                         | Departments, goals, charters, routing, HR, SOP engine, budgets, vetoes             |
| `packages/learning`, `packages/memory`                                 | Traces, lessons, distillation, evals, graduation; working/episodic/graph memory    |
| `packages/finance`, `packages/trading`                                 | Double-entry ledger; paper trading engine                                          |
| `packages/packs`                                                       | Pack data (roles, SOPs, skills) and the validating loader                          |
| `packages/connectors`, `packages/adapters`                             | Connector SDK and mocks; coding-agent teacher adapters and intake MCP server       |
| `packages/cli`, `packages/console`, `packages/trace`, `packages/evals` | The `hades` command, approval console, trace stream, gate suites                   |
| `knowledge/`                                                           | Survey, plan, architecture, ADRs, policies, threat model, runbooks, glossary       |
| `docs/`                                                                | User and contributor guides: quickstart, concepts, CLI, linking, packs, connectors |
| `tickets/`                                                             | The build plan as ticket files, with a generated [`INDEX.md`](tickets/INDEX.md)    |
| `scripts/`                                                             | Build, audit, license, notices, ticket tooling and the pre-commit helper           |
| `.claude/`                                                             | Skills, a reviewer agent and a command for working on this repo with Claude Code   |

## Documentation

Start with [docs/README.md](docs/README.md).

- [Quickstart](docs/quickstart.md) — build, demo, vault, goal, approval.
- [Concepts](docs/concepts.md) — goals, charters, teams, cards, taint, skills, budgets, learning, kill switch.
- [CLI reference](docs/cli.md) — every command, option and exit code.
- [Linking a coding agent](docs/linking-an-agent.md) — the MCP server and the rule.
- [Writing a pack](docs/writing-a-pack.md) and [writing a connector](docs/writing-a-connector.md).
- [Simulated vs real](docs/simulated-vs-real.md) — what is a mock and what is not done.
- [Architecture](knowledge/architecture/overview.md), [trust kernel](knowledge/architecture/trust-kernel.md), [ADRs](knowledge/adr/).
- [Security invariants](knowledge/policies/security-invariants.md), [threat model](knowledge/security/threat-model.md), [runbooks](knowledge/runbooks/dev-setup.md).
- [Glossary](knowledge/glossary.md) and the [ticket index](tickets/INDEX.md).

## Development

```bash
npm ci
npm run check                  # format, lint, typecheck, tests, license, secrets, notices, audit, tickets
npm run typecheck -- vault     # one package
npx vitest run packages/vault  # one package's tests
npm run build                  # dist/hades.mjs + dist/packs
npm run tickets -- next        # unblocked tickets, p0 first
```

- Node 22, TypeScript strict, ESM, zod at every boundary, vitest + fast-check.
- Money is a decimal string, never a float. Tests are deterministic and need no network.
- New behaviour needs a test that would fail without it; security fixes need a regression test.
- Do not commit a real secret, even in a fixture: `npm run check:secrets` fails on a complete provider token.
- A hook lives in [`.claude/`](.claude/) for working on this repository with Claude Code, and [`.claude/skills/`](.claude/skills) encodes the invariants.

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [dev setup runbook](knowledge/runbooks/dev-setup.md).

## Contributing

Contributions are welcome, especially adversarial ones: tests that try to break a control, reviews that read the trust kernel as an attacker, and documentation that says only what is true.

1. Read [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md).
2. Pick a ticket (`npm run tickets -- next`), or open an issue to propose one, and say you are taking it.
3. Tick an acceptance criterion only when you ran it and saw it pass. Use `partial` and list the gaps otherwise.
4. Run `npm run check` before opening a pull request.

Good first issues are the `todo` and `partial` tickets in [`tickets/INDEX.md`](tickets/INDEX.md). Security reports go privately through [SECURITY.md](SECURITY.md) — never a public issue.

## Security policy

Report vulnerabilities privately via the repository's **Security** tab → **Report a vulnerability**, or see [SECURITY.md](SECURITY.md) for the fallback and what a good report contains. Use synthetic secrets, never test a system you do not own, and do not post exploit details publicly. We aim to acknowledge within 7 days and to decide within 30. There is no bounty program.

## Releases

Releases are built by [`.github/workflows/release.yml`](.github/workflows/release.yml) when a `v*` tag is pushed: it runs the full check and build, packages `hades-v<version>.tar.gz` with the bundle, packs, `LICENSE`, `THIRD_PARTY_NOTICES.md` and `hades.mjs.LEGAL.txt`, writes a `.sha256` beside each artifact, generates a CycloneDX SBOM and a build-provenance attestation, and creates the GitHub release from [RELEASE_NOTES.md](RELEASE_NOTES.md).

To verify a download:

```bash
sha256sum -c hades-v3.0.0.tar.gz.sha256
gh attestation verify hades-v3.0.0.tar.gz --repo prasadm1022/hades-vault
```

v3.0.0 is the first public release. It has had no external security review: the controls are implemented and tested, but treat each one as a design claim rather than a verified guarantee. A tag that has carried a download is never moved or deleted; a bad release is fixed forward with a new version. The one exception made before anything was downloadable is recorded in [CHANGELOG.md](CHANGELOG.md).

## Versioning and changelog

The project follows [Semantic Versioning](https://semver.org/) from its first release and [Keep a Changelog](https://keepachangelog.com/). See [CHANGELOG.md](CHANGELOG.md) for what changed and [RELEASE_NOTES.md](RELEASE_NOTES.md) for the current release. Breaking changes will be called out with a migration note.

## License

MIT — see [LICENSE](LICENSE). Copyright © 2026 Prasad Madusanka.

You may use, modify, distribute and sublicense this software, including commercially, provided the copyright notice and permission notice are included. Third-party code keeps its own license; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), the generated per-bundle notice (`dist/hades.mjs.LEGAL.txt`) and the [license and reuse policy](knowledge/policies/license-and-reuse.md). Pack skills are checked against a permissive allowlist in CI.

## Acknowledgements

Built on the shoulders of [Node.js](https://nodejs.org), [TypeScript](https://www.typescriptlang.org), [zod](https://zod.dev), [vitest](https://vitest.dev), [fast-check](https://fast-check.dev), [esbuild](https://esbuild.github.io), the [Model Context Protocol SDK](https://github.com/modelcontextprotocol/typescript-sdk), [hash-wasm](https://github.com/Daninet/hash-wasm), [yaml](https://eemeli.org/yaml/) and [semver](https://github.com/npm/node-semver). The Agent Skills layout follows the open `SKILL.md` convention. Thanks to the security researchers whose public work on capability systems, prompt injection and taint analysis shaped the design — and to everyone who files a careful bug report.
