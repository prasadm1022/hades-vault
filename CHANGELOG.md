# Changelog

All notable changes to hades-vault are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project intends to follow [Semantic Versioning](https://semver.org/) from its first release.

Nothing has been released. The first release, v0.1.0, is tracked by HV-122 and will be a pre-release. Until then everything is under Unreleased, and [`tickets/INDEX.md`](tickets/INDEX.md) says what is done, partial or planned.

## [Unreleased]

### Added

- TypeScript monorepo on Node 22 with 16 packages, strict types, zod at every boundary, vitest and fast-check, and one command (`npm run check`) for format, lint, typecheck, tests, license, secret-literal and ticket checks.
- Trust kernel: a keystore with passphrase and printed recovery key, field-encrypted SQLite storage, an encrypted blob store, a secret store that returns handles, a secret scrubber and a hash-chained audit log (`@hades/vault`); and the `vaultd` process with capability tokens, approval cards, single-use receipts, step-up checks, a kill switch, an egress broker, a tool gateway and taint tracking (`@hades/vaultd`).
- Agent runtime: provider interface with Anthropic Messages and OpenAI-compatible providers, scripted and replay providers for tests, the agent loop, cost accounting, a model router, reversible context compaction, an MCP client pool, built-in tools and an execution sandbox policy (`@hades/runtime`).
- Skills: SKILL.md codec and validator, a static scanner, ed25519 signing and revocation, a registry with quarantine, a loader and an evaluation harness (`@hades/skills`).
- Company: thirteen departments as data, goal intake and charters, routing, ticket decomposition, HR, the SOP engine, budgets, conflict handling, vetoes and sign-off (`@hades/org`).
- Learning plane: provider-terms gate, trace recorder, reviewer and lessons, distiller, quarantine evaluation, eval board, promotion ladder, graduation levels G0 to G3, strategy notes, a low-risk backlog generator and a teacher-dependence report (`@hades/learning`), and working, episodic and graph memory (`@hades/memory`).
- Domain engines: a double-entry ledger with reports (`@hades/finance`) and a paper trading engine with scorecard, replay and paper clock (`@hades/trading`). Nothing routes a live order.
- Connector SDK with a conformance kit, and mock-backed email and calendar connectors (`@hades/connectors`).
- Department packs for software development, maintenance, research and development, executive, HR, ops, security, QA and audit, data and finance, with legal and compliance and marketing in part, and a consent and send gate (`@hades/packs`).
- The `hades` command with an offline scripted demo, a local approval console, coding-agent adapters and the goal-intake MCP server (`@hades/cli`, `@hades/console`, `@hades/adapters`). The demo and the console are partial; see their tickets.
- Project documents: architecture, ADRs, license and reuse policy, provider terms, threat model, security invariants, survey, plan and runbooks under `knowledge/`; `SECURITY.md`; `CONTRIBUTING.md`; `THIRD_PARTY_NOTICES.md` and its generator; Claude Code skills for contributors under `.claude/`.

### Known limits

- No external security review. Internal adversarial passes ran and their findings are fixed or recorded in `knowledge/security/review-internal.md`; an internal review is not a substitute.
- Model calls in tests, gates and the demo are scripted or replayed. The gate suites test the machinery, not model quality.
- Several tickets are partial or blocked on outside parties (counsel, an external review, real sandbox accounts, a licensed data feed, hardware keys). See `tickets/INDEX.md`.
- Windows and macOS have not been run.
