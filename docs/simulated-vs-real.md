# Simulated vs real

This page says what in hades-vault runs for real, what is simulated, and what is not done because it needs the outside world. It is accurate as of 2026-12-03. The live record is [`tickets/INDEX.md`](../tickets/INDEX.md). If this page and the index disagree, the index is right.

## Read this first

- hades-vault is pre-release. It was built in one autonomous pass.
- No external security review has happened. Do not use it to protect anything you cannot afford to lose.
- Nothing has run against a real model. Every model in a test, a gate suite and the demo is a script.
- Trading is paper only. Nothing in this repository routes a live order.
- CI has never run on a hosted runner. Linux is the only platform that has been run.

"Real" below means the code runs and has tests. It does not mean reviewed, and it does not mean tried against a real service.

## Real

- **The vault.** Keystore with a passphrase and a recovery key, encrypted blobs, SQLite storage, secret handles, the scrubber and the hash-chained audit log. The CLI test unlocks a vault with the production key derivation.
- **vaultd.** A separate process with its own sockets: capability tokens, approval cards with a presence check, single-use receipts, the kill switch, taint tracking, the egress broker and the tool gateway. The tests run the daemon as a real child process.
- **The company (`org`).** Intake, charters, routing, HR, teams, the SOP loop, budgets, vetoes and sign-off, over a SQLite file.
- **The runtime.** The agent loop, the built-in tools, the MCP pool and the model router.
- **Skills.** The SKILL.md codec, the content hash, the scanner, signing and revocation, the registry and the loader. The scanner is a set of text patterns. It is not a sandbox.
- **The CLI and the console.** Every command in the [CLI reference](cli.md), the single-file bundle and the approval console.
- **Packs.** The loader and fourteen packs of roles, SOPs and skills, all as data.
- **Finance and trading engines.** A double-entry ledger and a paper trading engine.
- **The connector SDK.** The HTTP client, retries, the rate limit and the conformance kit.

## Simulated or mock-backed

- **Models.** Tests, the five gate suites and the demo use scripted providers. They test the machinery. They say nothing about model quality. Charters come from a fixed template, not a model.
- **Provider wire formats.** The Anthropic and OpenAI-compatible conversions are tested against fixtures written by hand from the public API references. They are not recorded payloads ([HV-027](../tickets/HV-027-provider-interface-and-message-conversions.md), partial).
- **The demo.** It uses a fast, test-strength key derivation and a public passphrase. Its vault is worthless as a real one.
- **Teachers.** The Codex and Qoder profiles are tested against fake CLIs that imitate an assumed format. The Claude Code profile was checked once by hand against the real CLI.
- **Email and calendar.** The connectors sit on in-memory backends. No test reaches a mail server ([HV-097](../tickets/HV-097-email-and-calendar-connectors.md), partial).
- **Market data.** Prices are replayed from files. Orders go to the paper engine.
- **Egress.** The broker is tested with a fake resolver and transport. The real transport has only reached a loopback server.
- **The sandbox.** The Docker command is built and tested against a fake runner, not a Docker daemon.
- **Learning.** The distiller and the evaluation run on scripted models and generated cases. The CLI records runs when you turn recording on. Nothing in the CLI promotes a skill, so levels stay at G0.
- **Staging deploy.** The `deploy.staging` tool only returns a string.

## Needs the outside world, and is not done

- **Counsel review of provider terms** ([HV-006](../tickets/HV-006-counsel-review-of-provider-terms.md)). Until a lawyer signs off, the default terms table approves no closed provider. A real run is recorded as metadata only.
- **External security review** ([HV-108](../tickets/HV-108-external-security-review.md)). The project's own agents cannot do it. An internal adversarial review has found and fixed issues, and is still partial ([HV-110](../tickets/HV-110-adversarial-internal-security-review.md)). It is not a substitute.
- **Real accounting, bank, CRM, ads and broker connectors** ([HV-098](../tickets/HV-098-accounting-bank-crm-ads-and-broker-connectors.md)). They need vendor sandbox accounts.
- **OS keychain backends** ([HV-113](../tickets/HV-113-os-keychain-backends.md)). They need each operating system.
- **Cross-OS CI** ([HV-069](../tickets/HV-069-cross-os-ci-verification.md)). macOS and Windows are unrun.
- **CI on hosted runners** ([HV-010](../tickets/HV-010-ci-workflow.md), partial). The workflow is written and has never run.
- **A licensed market data feed** ([HV-094](../tickets/HV-094-licensed-market-data-feed.md)) and **live trading** ([HV-116](../tickets/HV-116-live-trading-under-signed-limits.md)). Live trading is not part of v0.1 and may never be justified.
- **Auto-send rules** ([HV-117](../tickets/HV-117-auto-send-rules.md)). Every send needs a card.

## Planned or deferred inside the project

- **No way to sign a skill from the CLI** ([HV-124](../tickets/HV-124-skill-signing-command-and-pack-activation.md), deferred). Pack skills install in quarantine and stay there. A pack's roles and SOP instructions reach the model. Its skills do not.
- **No model key command.** `hades run` builds an Anthropic provider, but a real call would be denied until model calls get their own grant. Use `hades demo` to see the loop.
- **No recovery-key use or passphrase change.** No command accepts the recovery key, and none changes the passphrase.
- **No second approver.** A card that needs two approvers cannot be approved until TOTP secrets can be enrolled.
- **Plain company data.** `<home>/org.sqlite` is not encrypted. Whole-file encryption ([HV-112](../tickets/HV-112-sqlcipher-backend.md)) is deferred.
- **No real mail or calendar.** vaultd's egress carries HTTP only, so IMAP, SMTP and CalDAV need new work.
- **The timer is yours.** `hades schedule run-due` is for your cron. The Marketing digest has no search tool to read with.
- **Also deferred:** document production tools ([HV-099](../tickets/HV-099-document-production-tools.md)), the weight training pipeline ([HV-114](../tickets/HV-114-optional-weight-training-pipeline.md)) and a Rust port of vaultd ([HV-115](../tickets/HV-115-evaluate-a-rust-port-of-vaultd.md)).

## What this means for you

Use hades-vault to read the design, run the demo and try the commands in a throwaway home. Do not give it credentials that matter. Do not treat a passing gate suite as proof that a department does good work. It shows the machinery runs.

The [threat model](../knowledge/security/threat-model.md) lists what is not defended. Each package README has its own "what is real, what is simulated" section and its known gaps.
