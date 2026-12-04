# hades-vault

Open-source agentic framework. **Hades** is the framework, an AI company you direct as CEO: you give a goal, the core routes it to departments, department heads staff teams, and each team runs a fixed loop until you sign off. **Vault** is the private datastore and trust kernel: a separate process (`vaultd`) holds every key, and no agent can approve its own money or irreversible actions.

Status: v3.0.0 is the first public release, built in one autonomous pass. Nothing here has had an external security review. Do not describe it as production-ready.

## Where things are

| Path                                       | What                                                                                    |
| ------------------------------------------ | --------------------------------------------------------------------------------------- |
| `packages/schemas`                         | zod schemas and port interfaces; the contracts everything builds against                |
| `packages/vault`                           | Storage and crypto: keystore, encrypted blobs, SQLite, secrets, scrubber, audit chain   |
| `packages/vaultd`                          | The trusted process: tokens, approvals, receipts, step-up, kill switch, egress, gateway |
| `packages/runtime`                         | Agent loop, providers, router, MCP pool, built-in tools                                 |
| `packages/skills`                          | SKILL.md codec, scanner, signing, registry, loader                                      |
| `packages/org`                             | Departments, employees, teams, charters, tickets, SOP engine, budgets                   |
| `packages/learning`, `packages/memory`     | Traces, lessons, distiller, graduation, memory                                          |
| `packages/finance`, `packages/trading`     | Double-entry ledger; paper trading engine (no live trading)                             |
| `packages/connectors`, `packages/adapters` | Connector SDK; coding-agent adapters and intake MCP server                              |
| `packages/packs`                           | Department packs: role templates, SOPs, skills                                          |
| `packages/cli`, `packages/console`         | `hades` command and the approval console                                                |
| `packages/evals`                           | Gate suites and the offline demo                                                        |
| `tickets/`                                 | The build plan as tickets (`INDEX.md` is generated)                                     |
| `knowledge/`                               | Survey, architecture, policies, decisions, glossary, runbooks                           |
| `.claude/skills/`                          | Skills for working on this repo                                                         |

Start with `knowledge/README.md`.

## Commands

```
npm run check                       # format, lint, typecheck, test, license, tickets
npm run typecheck -- vault          # one package
npx vitest run packages/vault       # one package's tests
npx eslint packages/vault && npx prettier --check packages/vault
npm run tickets -- next --area packages/vault
```

Node 22, ESM only, TypeScript strict. `node:sqlite` for storage.

## Conventions

- Import other packages only as `@hades/<name>` (public `src/index.ts`). Lint forbids deep imports.
- Depend on port interfaces from `@hades/schemas`, not on another package's implementation. The CLI wires the real ones.
- Validate every external input with zod: files, sockets, model output, tool output, CLI flags.
- Money is a decimal string of integer minor units. Never floats. Hash structured data with `canonicalJson`, bind receipts with `hashArgs`.
- Tests live in `packages/<name>/test/*.test.ts`, are deterministic, and use no network and no real sleeps. Use the scripted provider, fake clocks and fake ports.
- Relative imports have no extension. Prefer small modules. Comment the why.
- Every package has a `README.md` that says what works, what is simulated and the known gaps.

## Security invariants (never break these)

1. The runtime never holds a secret. It holds handles; vaultd injects credentials at the last network hop.
2. Permissions only narrow: effective grant = intersection of every layer. Learning never widens hands.
3. Every external write needs a single-use receipt bound to `hashArgs(tool, args)`.
4. Money, trading, credentials, cloud resources, publishing and irreversible actions always need a human-approved card. Never auto-approve. Cards expire to deny.
5. Content from outside the trust boundary taints the run. A tainted run loses reserved classes. Only a human clears taint.
6. Goals from coding agents are drafts. Approval happens only in the vault console with a presence check.
7. Skills are hash-pinned, signed and scanned; quarantined skills get no tools and no network. Signing keys are never held by an agent.
8. Fail closed. No secret value in any log, error, trace or test snapshot.
9. Trading is paper only. Nothing in this repo routes a live order.

## No realistic secrets in the repo

GitHub push protection blocks any push that contains a complete provider token, even a documentation example. Never write one as a single literal in source, tests, fixtures or docs (Stripe, GitHub, Slack, AWS, Google, Anthropic, SendGrid, npm, PEM private keys). Build it from parts at runtime, for example `["sk", "live", x].join("_")`. `npm run check:secrets` enforces this. Never rewrite pushed history and never use a push-protection bypass link; fix the file.

## Tickets and honesty

Work from `tickets/`. Mark `done` only when every acceptance criterion is ticked and has a test or document behind it; otherwise `partial` and say what is missing in the ticket. Gate suites run on scripted providers, so they test the machinery and not model quality; say so in reports.

## Commits

One short line, conventional prefix (`feat(vault): ...`, `fix(org): ...`, `docs: ...`). No body. Several agents may share the checkout, so commit only your own paths: `scripts/agent-commit.sh "feat(vault): keystore" packages/vault tickets`. Never `git add -A`, stash, reset or checkout in a shared tree.

## License

MIT. Reuse of other projects follows `knowledge/policies/license-and-reuse.md`: copy and adapt only permissive code, keep notices, record provenance in `ORIGIN.json` under `third_party/`; copyleft tools run as separate pinned sidecars; AGPL and GPL source is reference only and rebuilt clean-room.
