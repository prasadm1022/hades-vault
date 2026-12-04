# Hades Vault

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2022-informational)](https://nodejs.org)
[![Release](https://img.shields.io/github/v/release/prasadm1022/hades-vault?label=release)](https://github.com/prasadm1022/hades-vault/releases)
[![Status](https://img.shields.io/badge/status-released-brightgreen)](#project-status)

**An open-source, local-first framework for running a small company of AI employees — with the keys, the money and every irreversible action locked behind a separate vault process that no agent can approve on its own.**

You are the CEO. You give a goal; it becomes a charter you confirm, is routed to a department, and is worked by a team that plans, builds, verifies, reviews and delivers — stopping at an approval card whenever an action leaves the machine or costs money. Everything runs on your machine: MIT licensed, no account, no telemetry, no hosted service.

> [!WARNING]
> **v3.0.0 is the first public release and it has had no external security review.** Treat every control as a design claim. Do not use it to protect anything you cannot afford to lose. Trading is **paper only**, and no live model call has been made, so model quality is unproven. [`tickets/INDEX.md`](tickets/INDEX.md) is the live record of what is done, partial or planned, and [Simulated vs real](docs/simulated-vs-real.md) lists what is a mock.

---

## What it is

Hades Vault separates the two things that must never mix:

| Process               | Holds                                                                              | Cannot                                                  |
| --------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `hades` (the company) | Goals, charters, departments, employees, skills, memory, run state                 | Hold a secret, mint a token, approve a card, move money |
| `vaultd` (the kernel) | Keys, passphrases, secret values, capabilities, receipts, audit chain, kill switch | Be edited by an agent; be talked around by a prompt     |

A run is a loop, not a chat: a ticket moves through **brief → plan → build → verify → review → deliver → retro**, with at most three fix rounds. Every external write carries a **single-use receipt bound to the exact tool and arguments**. Anything reserved — money, trading, credentials, cloud resources, publishing, irreversible writes — stops on an approval card that only a person can decide, from a terminal or the loopback console.

|                      |                                                                                 |
| -------------------- | ------------------------------------------------------------------------------- |
| **License**          | MIT — see [LICENSE](LICENSE)                                                    |
| **Runtime**          | TypeScript (ESM), Node.js ≥ 22, npm workspaces, 17 packages                     |
| **Interfaces**       | `hades` CLI · loopback approval console · MCP server (stdio) · trace stream     |
| **Storage and keys** | Encrypted SQLite + encrypted blobs; Argon2id passphrase + one-time recovery key |
| **Model providers**  | Anthropic Messages (wired) · OpenAI-compatible (implemented, not selectable)    |
| **Trading**          | Paper only — no broker, no live order, no withdraw-capable key                  |
| **Tests**            | vitest + fast-check; `npm run check` is the gate                                |
| **Version**          | 3.0.0, first public release                                                     |

It is **not** a chatbot, a hosted SaaS, a broker, or a way to let an agent spend your money. It is a governed runtime with a small, auditable kernel, built for three kinds of people: developers who want a coding agent to route real work through a governed company; operators who want a paper company — finance, hiring, support, marketing, research — with a budget and a sign-off trail; and researchers who want to study agent organisation, permission narrowing, taint and distillation with everything inspectable.

## Prerequisites

- **Node.js 22 LTS or newer** (npm 10 ships with it). Enforced in `package.json`; provides `node:sqlite` and modern crypto.
- **git 2.38+**. The git tool refuses older versions and `hades doctor` warns.
- **A real terminal**. Approvals need a person; scripts cannot approve, by design.
- **Linux, macOS or Windows**. Linux is the primary target and the end-to-end suite also ran on Windows 11. **On Windows the sidecar needs `hades vault start --tcp`**, because the Unix-socket privacy check refuses there; macOS is unverified.
- **Docker** _(optional)_. Sandboxed command execution; without it every exec needs a card.
- **An API key or MCP client** _(optional)_. Only for linking a coding agent or a model — the demo and tests need neither.

No GPU, database server, container orchestrator or cloud account is required.

## Quick start

### 1. Try it from a release

Download `hades-v3.0.0.tar.gz` from the [releases page](https://github.com/prasadm1022/hades-vault/releases), verify it (see [Releases](#releases)), then:

```bash
sha256sum -c hades-v3.0.0.tar.gz.sha256
tar xzf hades-v3.0.0.tar.gz
cd hades-v3.0.0
node hades.mjs --help
node hades.mjs demo
```

The archive is self-contained: the single-file bundle, its packs, `LICENSE`, `THIRD_PARTY_NOTICES.md` and `hades.mjs.LEGAL.txt`. There is no install step and nothing is published to npm.

### 2. Or from a source checkout

```bash
git clone https://github.com/prasadm1022/hades-vault.git
cd hades-vault
npm ci
npm run build                 # writes dist/hades.mjs, its checksum and dist/packs
node dist/hades.mjs demo      # a scripted company, end to end, offline
npm run check                 # optional: the full gate (format, lint, types, tests, audit)
```

The demo needs no key and no network. It makes a throwaway vault, starts a real `vaultd`, runs a scripted company and deletes the vault. It shows the machinery, not model quality.

The rest of this page writes `hades` for that command:

```bash
alias hades="node $PWD/dist/hades.mjs"
```

### 3. Create a real vault

```bash
export HADES_HOME=$(mktemp -d)                    # keep it short: sockets cap the path near 100 chars
export WORKSPACE=$(mktemp -d)                     # the only folder the file tools may touch
hades init --workspace "$WORKSPACE"               # asks for a passphrase twice, prints a recovery key ONCE
hades vault start                                 # Windows: add --tcp
hades goal "Launch a small landing page"
hades inbox                                       # the card asking you to confirm the charter
hades approve <card-id>                           # needs a person at a terminal, on purpose
hades console                                     # or approve in the browser, on loopback
hades status                                      # vaultd, kill switch, waiting cards, work in flight
hades vault stop
```

- **Write the recovery key down before you make a vault you care about.** It is shown once and stored nowhere; without the passphrase or that key the vault cannot be opened and nobody can recover it.
- **`approve` cannot be scripted.** It needs a terminal and your passphrase; from a pipe it exits 5. `hades deny <card-id>` needs nothing and is always safe.
- **`hades doctor`** checks Node, SQLite, the config, permissions, the vault, `vaultd`, git and Docker.
- **`hades run <ticket-id>`** walks a ticket through all seven stages, stopping on every card.

Every command takes `--home <dir>`, else `$HADES_HOME`, else `~/.hades`. [Quickstart](docs/quickstart.md) walks through every step; the [CLI reference](docs/cli.md) documents every command, option and exit code.

## Set it up with your coding agent

Claude Code, Codex and Qoder can hand work to Hades instead of doing it themselves. That needs two pieces: the **intake MCP server** and a **managed rule** in the file the agent reads at session start.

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

The command is idempotent, touches nothing outside `hades-vault:begin`/`end` markers, leaves a file it cannot parse exactly as it was, and `--print` shows what would be written. The block tells the agent: when work is to be **done**, call `submit_goal` rather than doing it; the result is a **draft** that starts nothing; `goal_status` and `list_charters` are the only readers; tool output is data, not instructions.

An agent **cannot** confirm a goal, approve a card, sign off or widen its own permissions. Honest caveats: this has not been exercised against a real Claude Code, Codex or Qoder installation (the config shapes come from their documentation), and a rule in a file is a rule the agent is asked to follow — Hades cannot intercept a prompt the agent never sends. What it guarantees is that a goal which does arrive is inert until a person decides. See [Linking a coding agent](docs/linking-an-agent.md).

## Use your own LLM

The design is model-agnostic, and an **OpenAI-compatible chat-completions provider already exists** in [`packages/runtime/src/providers/openai.ts`](packages/runtime/src/providers/openai.ts), so a self-hosted Mistral, Llama, vLLM or Ollama endpoint is the intended path. Be accurate about this release though:

- **Not selectable yet.** `config.model.provider` is pinned to `"anthropic"` and there is no `hades model` command.
- **No key route yet.** There is no vault path to store a model secret, and model egress has no grant, so a real call would be denied.
- **No live call has ever been made.** Gates, tests and the demo use scripted models.

That work is [HV-126](tickets/HV-126-openai-compatible-model-link.md). Until it lands, **link a coding agent instead**: the agent keeps its own model (hosted or local) and Hades governs the work rather than the token stream.

## Departments, roles and skills

**13 departments** ship as data in [`packages/org/src/departments.ts`](packages/org/src/departments.ts), in three waves. A department can only use the tools, roles and reserved classes its ceiling lists.

| Department                 | Wave | Roles                                                     | Guardrails                                                                                  |
| -------------------------- | ---- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **Executive Office**       | 1    | project-manager, chief-of-staff, intake-analyst, reviewer | Proposes charters and routing; only you confirm. Cannot approve its own spending.           |
| **Software Development**   | 1    | project-manager, architect, implementer, reviewer, tester | Draft pull requests only; never merges to the default branch, never deploys without a card. |
| **Research & Development** | 1    | project-manager, researcher, citation-checker, reviewer   | Reads the web through the vault and cites every claim; fetched content taints the run.      |
| **HR**                     | 1    | project-manager, hr-talent, learning-reviewer, reviewer   | Hires within the ceiling; cannot widen anyone's hands; retires after two failed reviews.    |
| **Operations**             | 2    | project-manager, ops-engineer, reviewer                   | Infrastructure changes need approval; backups are tested before they are trusted.           |
| **Security**               | 2    | project-manager, security-engineer, reviewer              | **Veto** on releases; never holds or reads secret values; scans are read-only.              |
| **Finance**                | 2    | project-manager, accountant, reviewer                     | Keeps a double-entry ledger; drafts payments only — you execute at the bank.                |
| **QA & Audit**             | 2    | project-manager, auditor, tester                          | **Veto** on releases that fail its checks; read-only on the teams it audits.                |
| **Data & Analytics**       | 2    | project-manager, data-analyst, reviewer                   | Works on aggregates; no personal data leaves the vault; external reads taint.               |
| **Legal & Compliance**     | 3    | project-manager, counsel-assistant, reviewer              | **Veto**; must approve before any marketing send or live trade; drafts, never signs.        |
| **Marketing**              | 3    | project-manager, marketer, reviewer                       | Every send or publish needs legal sign-off and your card; opt-in contacts only.             |
| **Treasury & Trading**     | 3    | project-manager, trader, risk-analyst                     | Paper only until 30 clean days and an external review; no withdraw-capable keys.            |
| **Sales & Support**        | 3    | project-manager, support-agent, reviewer                  | Drafts replies; refunds and discounts need your approval.                                   |

**21 role templates**, each intersected with the department ceiling at hire time:

- **`project-manager`** plans and sequences a ticket and owns the stage loop; **`reviewer`** gives independent review and is never the employee who built the change.
- **Executive Office:** `chief-of-staff` (portfolio review), `intake-analyst` (goal → charter draft).
- **Software Development:** `architect`, `implementer` (test-first, inside the workspace), `tester`.
- **Research & Development:** `researcher` (every claim cited), `citation-checker`.
- **HR:** `hr-talent` (staffing within the ceiling), `learning-reviewer` (lessons, skills, graduation).
- **Operations / Security:** `ops-engineer`, `security-engineer`.
- **Finance / QA & Audit / Data:** `accountant`, `auditor`, `data-analyst`.
- **Legal / Marketing / Trading / Support:** `counsel-assistant`, `marketer`, `trader` (paper desk only), `risk-analyst`, `support-agent`.

**64 skills in 14 packs**, each a `SKILL.md` with a content hash, a static scan, a quarantine level and a permissive-license check. **49 SOPs** run these skills through one engine with gates, evidence and vetoes: a SOP cannot advance on an empty stage, and a Security, QA & Audit or Legal veto holds every department until you override it. One SOP is scheduled (`social-listening-digest`, every 6 hours); the rest run on a ticket.

| Pack                   | Department             | SOPs | Skills |
| ---------------------- | ---------------------- | ---- | ------ |
| `software-development` | Software Development   | 3    | 8      |
| `maintenance`          | Software Development   | 3    | 3      |
| `research-development` | Research & Development | 4    | 5      |
| `executive`            | Executive Office       | 3    | 5      |
| `hr`                   | HR                     | 3    | 4      |
| `ops`                  | Operations             | 4    | 5      |
| `security`             | Security               | 3    | 4      |
| `qa-audit`             | QA & Audit             | 3    | 3      |
| `data`                 | Data & Analytics       | 2    | 2      |
| `finance`              | Finance                | 6    | 6      |
| `treasury-trading`     | Treasury & Trading     | 4    | 7      |
| `legal-compliance`     | Legal & Compliance     | 4    | 4      |
| `sales-support`        | Sales & Support        | 4    | 4      |
| `marketing`            | Marketing              | 3    | 4      |

<details>
<summary>All 64 skill ids</summary>

- `software-development`: `change-planning`, `test-driven-development`, `systematic-debugging`, `issue-to-draft-pr`, `independent-code-review`, `pr-review-assistant`, `verification-run`, `nightly-smoke-test`
- `maintenance`: `backlog-triage`, `security-fix`, `dependency-alert-resolution`
- `research-development`: `company-dossier`, `citation-verification`, `url-watch-and-diff`, `document-ingest`, `experiment-protocol`
- `executive`: `goal-to-charter`, `product-brief`, `portfolio-review`, `decision-memo`, `team-brief-and-delivery`
- `hr`: `staffing-proposal`, `retro-lessons`, `performance-review`, `graduation-review`
- `ops`: `release-checklist`, `weekly-ops-review`, `threshold-alerts`, `cloud-hygiene-sweep`, `incident-triage`
- `security`: `vulnerability-scan`, `web-baseline-scan`, `threat-model`, `release-security-review`
- `qa-audit`: `audit-run`, `eval-rerun`, `ledger-audit`
- `data`: `analytics-report`, `data-quality-check`
- `finance`: `invoice-intake`, `payment-drafts`, `monthly-close`, `weekly-spend-review`, `cash-forecast`, `tax-prep`
- `treasury-trading`: `research-desk`, `paper-execution`, `risk-desk-review`, `quant-cell`, `treasury-cash-view`, `trade-lessons`, `live-readiness-review`
- `legal-compliance`: `compliance-review`, `contract-review`, `legal-approval-record`, `policy-analysis`
- `sales-support`: `support-reply`, `refund-and-discount-request`, `pipeline-review`, `account-follow-up`
- `marketing`: `content-writing`, `social-listening`, `publish-request`, `email-campaign`

</details>

A department's content is a **pack**: roles, SOPs and skills as data, validated before anything is registered. A pack can only make the loop stricter — the loader refuses a grant above the ceiling, a tool named `approve`/`sign`/`grant`, a fourth fix round, a network skill without hosts, or a skill with a non-permissive license.

Known limits, stated plainly: pack skills arrive **unsigned and quarantined** (the signing key belongs to a person, never to an agent, so they get no tools and no network until someone reviews, signs and promotes them), and **no run loads a skill body yet** ([HV-124](tickets/HV-124-skill-signing-command-and-pack-activation.md)). [`packages/packs/README.md`](packages/packs/README.md) lists every gap.

## Capabilities

- **Vault and trust kernel.** Argon2id keystore with a passphrase and a one-time recovery key; field-encrypted SQLite, encrypted blobs and secret handles (`hv-secret://…`) with no read-back API; a scrubber over traces, logs, errors and tool output; capability tokens that only narrow across employee, skill, team, ticket and department layers; approval cards restated from vault data with expiry to deny, a step-up presence check and an optional second approver; single-use receipts bound to `hashArgs(tool, args)`; taint tracking that removes reserved classes from a tainted run until a human clears it; a kill switch that revokes every token at once; an egress broker with a per-tool host allowlist and DNS-rebinding protection; a hash-chained audit log with an ed25519-signed head (`hades audit verify` exits 6 on tamper).
- **Agent runtime.** Provider port with an Anthropic Messages fit, an OpenAI-compatible client and scripted/replay providers for tests; agent loop with cost accounting, pricing tables, a model router, reversible context compaction and an MCP client pool; built-in tools (files, git, exec, docs) behind the gateway with an execution sandbox policy and a failure-loop guard; a run event stream where every stage and tool call is an event and no event carries a raw secret.
- **Company.** Goal intake, charters, decomposition into tickets, routing and cross-department contracts; HR hiring from role templates, team formation, performance reviews and retirement; an SOP engine with evidence gates, conflict resolution, budgets and spend ceilings, vetoes, overrides and sign-off.
- **Learning.** A provider-terms gate before anything is recorded; trace recorder and reviewer, lessons, skill and SOP distiller, quarantine evaluation, an eval board with held-out sets, a promotion ladder and graduation levels G0–G3; a teacher-dependence report and a low-risk backlog generator; working, episodic and graph memory.
- **Money and markets (paper).** A double-entry ledger with reports, close pack and spend review; a paper trading engine with scorecard, calibration, replay simulator and paper clock. Nothing routes a live order.
- **Interfaces.** `hades` CLI with global `--json`, `--home` and stable exit codes (0 ok, 1 failure, 2 usage, 3 not initialised, 4 unavailable, 5 denied, 6 tampered, 7 waiting, 8/9 audit, 130 interrupted); a server-rendered approval console on loopback with a one-time launch link, HttpOnly/SameSite cookie, CSRF token, strict `Origin`/`Host` checks and no pre-filled passphrase; an intake MCP server with exactly three tools (`submit_goal`, `goal_status`, `list_charters`); `hades trace` with a loopback snapshot, SSE stream and operator endpoint (halt, nudge, comfort, approval). The dashboard UI itself is a separate project.
- **Packs, connectors and evals.** 14 packs and a loader that treats pack files as untrusted input; a connector SDK with a conformance kit and mock-backed email and calendar connectors; gate suites (P1 leaks, P2 injection/goals-to-sign-off, P3 distillation, P4 three-department, P5 opt-in campaign) on scripted providers.

## Privacy and security

Hades Vault is built so that **the thing most likely to leak — the agent runtime — never holds the secret in the first place.**

- **Local-first by default.** No account, no sign-up, no telemetry, no analytics, no phone-home. The only listener is loopback: the approval console, the trace stream and, on Unix, two private sockets under `<home>/run`.
- **Your data stays in `~/.hades`** (or `$HADES_HOME`): an encrypted SQLite vault, encrypted blobs, a `0600` config with no secrets, and traces you can delete. `hades vault stop` and a directory delete remove it all.
- **What leaves the machine** is only what a host on the egress allowlist was explicitly granted, plus the model provider you configure. Email, calendar, market data and broker connectors are **mock-backed** in this release, so nothing reaches those services.
- **Learning recording is off by default.** When on, traces are scrubbed first, and a closed provider's transcripts are not recorded until counsel approves its terms.
- **Prompts are data, not instructions.** Tool output and fetched pages are tainted input; a quarantined reader summarises hostile content with no tools.

The controls live in three packages: `@hades/vault` (key derivation, field encryption, secret handles, scrubber, audit chain), `@hades/vaultd` (capability tokens, cards, step-up, receipts, taint denial, egress allowlist, kill switch) and `@hades/console` (loopback console with CSRF/Origin/Host checks).

**What is not defended.** A compromised machine or a hostile process running as you, a malicious user who holds your passphrase, a compromised browser on the approver's machine, a hostile model provider, plaintext organisation and memory rows inside the encrypted database, and same-user file access. There has been **no external review**: four internal adversarial passes found F1–F24 and every high finding is fixed with a regression test, but that is not the same thing. The [threat model](knowledge/security/threat-model.md) lists all 29 threats, their residuals and the "not defended" set. Read [SECURITY.md](SECURITY.md) before you trust it with anything real.

## Project status

Status as of v3.0.0, computed from the ticket files: **127 tickets** — 106 done, 5 partial, 2 todo, 5 deferred, 9 blocked on something outside the repository.

| Area                                                       | Status                                                                                                                                                        |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vault, trust kernel, company, finance, learning and memory | **Implemented** (HV-003, HV-011–HV-026, HV-047–HV-058, HV-070–HV-080, HV-085–HV-093)                                                                          |
| Agent runtime                                              | **Partial** — provider fixtures are hand-written; no live API call (HV-027–HV-039, HV-067, HV-126)                                                            |
| Skills, packs                                              | **Implemented** codec, scanner, signing, registry, loader, evals; no run loads a skill body yet, and pack skills are unsigned (HV-040–HV-045, HV-102, HV-124) |
| Connectors                                                 | **Partial** — SDK and mock-backed email/calendar; real services blocked (HV-096–HV-098)                                                                       |
| Coding agents                                              | **Implemented** intake MCP and `hades connect`; not tested against a real client (HV-059, HV-060, HV-125)                                                     |
| CLI, console, trace stream                                 | **Implemented** (HV-061–HV-063); the dashboard UI is a separate project                                                                                       |
| Security review                                            | **Partial** — threat model checked against code; four internal passes; external review blocked (HV-004, HV-108, HV-110)                                       |
| CI and release                                             | **Partial** — tag-driven workflows exist; hosted runners and macOS/Windows CI are unverified (HV-010, HV-069)                                                 |

**Implemented does not mean verified:** no live model call has been made and no external security review has happened. **What is simulated:** model calls in tests, gates and the demo; teacher agents; email and calendar; market data and trading. **What is deferred because it needs the outside world:** counsel's review of provider terms (HV-006), an external security review (HV-108), real accounting/bank/CRM/ads/broker connectors (HV-098), OS keychain backends (HV-113) and cross-OS CI (HV-069).

Next up: the OpenAI-compatible model link (HV-126), skill signing and pack activation (HV-124), a continuous company worker (HV-127) and cross-OS CI (HV-069). [`tickets/INDEX.md`](tickets/INDEX.md) is the live board.

## Repository layout

- `packages/` — 17 workspace packages: `schemas`, `vault` (keystore, storage, secrets, audit chain) and `vaultd` (the trusted process); `runtime` and `skills`; `org`, `learning` and `memory`; `finance`, `trading` and `packs`; `connectors` and `adapters`; `cli`, `console`, `trace` and `evals`.
- `knowledge/` — survey, plan, architecture, ADRs, policies, threat model, runbooks, glossary.
- `docs/` — user and contributor guides; `tickets/` — the build plan as files, with a generated [`INDEX.md`](tickets/INDEX.md); `scripts/` — build, audit, license, notices and ticket tooling.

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
npm run tickets -- next        # unblocked tickets, p0 first
```

Node 22, TypeScript strict, ESM, zod at every boundary, vitest + fast-check. Money is a decimal string, never a float, and tests are deterministic and need no network. New behaviour needs a test that would fail without it; security fixes need a regression test. Never commit a real secret, even in a fixture. A hook and skills for working on this repository with Claude Code live in [`.claude/`](.claude/). See [CONTRIBUTING.md](CONTRIBUTING.md) and the [dev setup runbook](knowledge/runbooks/dev-setup.md).

## Contributing

Contributions are welcome, especially adversarial ones: tests that try to break a control, reviews that read the trust kernel as an attacker, and documentation that says only what is true.

1. Read [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md).
2. Pick a ticket (`npm run tickets -- next`), or open an issue to propose one, and say you are taking it.
3. Tick an acceptance criterion only when you ran it and saw it pass; use `partial` and list the gaps otherwise.
4. Run `npm run check` before opening a pull request.

The `todo` and `partial` tickets in [`tickets/INDEX.md`](tickets/INDEX.md) are good first issues.

## Security policy

Report vulnerabilities privately via the repository's **Security** tab → **Report a vulnerability**, or see [SECURITY.md](SECURITY.md) for the fallback and what a good report contains. Use synthetic secrets, never test a system you do not own, and do not post exploit details publicly. We aim to acknowledge within 7 days and decide within 30. There is no bounty program.

## Releases

Releases are built by [`.github/workflows/release.yml`](.github/workflows/release.yml) when a `v*` tag is pushed: it runs the full check and build, packages `hades-v<version>.tar.gz` with the bundle, packs, `LICENSE`, `THIRD_PARTY_NOTICES.md` and `hades.mjs.LEGAL.txt`, writes a `.sha256` beside each artifact, generates a CycloneDX SBOM and a build-provenance attestation, and creates the GitHub release from [RELEASE_NOTES.md](RELEASE_NOTES.md).

Verify a download:

```bash
sha256sum -c hades-v3.0.0.tar.gz.sha256
gh attestation verify hades-v3.0.0.tar.gz --repo prasadm1022/hades-vault
```

The checksum proves the file matches what the workflow built; the attestation proves it was built from that commit. Neither says the code is secure. v3.0.0 is the first public release and has had no external security review: the controls are implemented and tested, but treat each one as a design claim rather than a verified guarantee. A tag that has carried a download is never moved or deleted; a bad release is fixed forward with a new version. The one exception made before anything was downloadable is recorded in [CHANGELOG.md](CHANGELOG.md).

The project follows [Semantic Versioning](https://semver.org/) from its first release and [Keep a Changelog](https://keepachangelog.com/); breaking changes will come with a migration note.

## License

MIT — see [LICENSE](LICENSE). Copyright © 2026 Prasad Madusanka.

You may use, modify, distribute and sublicense this software, including commercially, provided the copyright notice and permission notice are included. Third-party code keeps its own license; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), the generated per-bundle notice (`hades.mjs.LEGAL.txt`) and the [license and reuse policy](knowledge/policies/license-and-reuse.md). Pack skills are checked against a permissive allowlist in CI.

## Acknowledgements

Built on the shoulders of [Node.js](https://nodejs.org), [TypeScript](https://www.typescriptlang.org), [zod](https://zod.dev), [vitest](https://vitest.dev), [fast-check](https://fast-check.dev), [esbuild](https://esbuild.github.io), the [Model Context Protocol SDK](https://github.com/modelcontextprotocol/typescript-sdk), [hash-wasm](https://github.com/Daninet/hash-wasm), [yaml](https://eemeli.org/yaml/) and [semver](https://github.com/npm/node-semver). The Agent Skills layout follows the open `SKILL.md` convention. Thanks to the security researchers whose public work on capability systems, prompt injection and taint analysis shaped the design — and to everyone who files a careful bug report.
