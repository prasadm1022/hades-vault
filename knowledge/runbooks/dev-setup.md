# Dev setup

How to get a working checkout, run the checks, try the command line and work on a ticket. Every command here is one that exists in `package.json`, `scripts/` or the `hades` command. Anything that does not exist yet is marked **Status: planned**.

hades-vault is pre-release and has had no external security review. Do not point a development checkout at anything you cannot afford to lose.

## What you need

- **Node 22.** `.nvmrc` says `22` and `package.json` requires `>=22`. Storage uses `node:sqlite`, which Node 22 provides and marks experimental, so every process prints an `ExperimentalWarning` on stderr. It does not touch stdout. Set `NODE_NO_WARNINGS=1` to hide it.
- **npm** (it comes with Node) and **git**.
- **A POSIX shell and `flock`** if you will use `scripts/agent-commit.sh` (Linux).
- **Docker** is optional. `hades doctor` reports whether it is there. The development pack's command sandbox builds `docker run` commands, which has been tested only against a fake runner, not a Docker daemon.

Linux is the platform that has been run. macOS and Windows have not (HV-069 is blocked on hosted runners), so expect surprises there: the loopback-TCP path for `vault start --tcp` is the likeliest.

## Get it running

```
git clone <repository url>
cd hades-vault
node --version          # v22.x
npm ci
npm run check
```

`npm run check` runs, in order: `format:check` (prettier), `lint` (eslint), `typecheck`, `test` (vitest), `check:license`, `check:secrets` and `check:tickets`. It should pass on a clean checkout. The tests use no network and no real sleeps, so they run offline. The CLI end-to-end test spawns real processes and unlocks a vault for real, which takes about 15 seconds.

## Work on one package

```
npm run typecheck -- vault                 # one package
npx vitest run packages/vault              # its tests
npx eslint packages/vault && npx prettier --check packages/vault
npx prettier --write packages/vault        # fix formatting
```

Replace `vault` with any directory under `packages/`. Import other packages only as `@hades/<name>`; lint forbids deep imports. Errors in packages other people are editing at the same time are not yours; say so in your report.

## Tickets

The build plan is one file per ticket in `tickets/`.

```
npm run tickets -- next                          # unblocked tickets, p0 first
npm run tickets -- next --area packages/vault    # or --phase P1
npm run tickets -- status HV-012 in-progress
npm run tickets -- status HV-012 done "one line"
npm run tickets -- check                         # front matter and the meaning of done
npm run tickets -- index                         # regenerate tickets/INDEX.md
```

`done` is enforced: `npm run check:tickets` fails if a `done` ticket has an unticked box. Tick a box only for a criterion you ran and saw pass. Use `partial` and list the gaps under `## Notes` when something is missing. Do not edit `tickets/INDEX.md` by hand. See the [`hades-tickets` skill](../../.claude/skills/hades-tickets/SKILL.md).

## Try the command

Build the single-file bundle and run the offline demo. It needs no key and no network, makes a throwaway vault, and deletes it afterwards.

```
npm run build                       # writes dist/hades.mjs, hades.mjs.sha256 and a LEGAL file
node dist/hades.mjs --help
node dist/hades.mjs demo
node --import tsx packages/cli/src/main.ts demo     # the same, from source
```

The demo uses a scripted model and a fast, test-strength key derivation with a public passphrase, so it shows the machinery and says nothing about model quality or about a real vault. Nothing here has been run against a real model.

To set up a real, local vault in a scratch home (every command takes `--home <dir>`, else `$HADES_HOME`, else `~/.hades`):

```
node dist/hades.mjs init --home ./scratch-home      # prints the recovery key ONCE; keep it
node dist/hades.mjs vault start --home ./scratch-home
node dist/hades.mjs doctor --home ./scratch-home
node dist/hades.mjs status --home ./scratch-home
node dist/hades.mjs vault stop --home ./scratch-home
```

`init` and `vault start` ask for the passphrase at the terminal; `--passphrase-stdin` reads it from a pipe instead. Never put a passphrase on a command line. Read the [recovery key runbook](recovery-key.md) before you create a vault you care about. `hades run` builds a real model provider but nothing has called one, and a real call would be denied until model calls get their own grant, so use the demo to see the loop. The command's [README](../../packages/cli/README.md) lists its known gaps.

## Conventions you will trip over

- **No realistic secrets, ever.** GitHub push protection rejects a push that contains a complete provider token, even in a document. Build one from parts at runtime, for example `["sk", "live", x].join("_")`. `npm run check:secrets` finds offenders. Never rewrite pushed history or use a push-protection bypass link; fix the file.
- **Tests are deterministic.** Use the scripted provider, fake clocks and fake ports. No network, no sleeps over 50 ms, temp directories removed.
- **Money is a decimal string of integer minor units.** Never a float. Hash structured data with `canonicalJson` and bind receipts with `hashArgs`.
- **Every package has a `README.md`** that says what works, what is simulated and the known gaps. Keep it true when you change the package.
- **Third-party code.** Read the [license and reuse policy](../policies/license-and-reuse.md) before copying or adding anything. After a dependency or vendored-code change, run `node scripts/third-party-notices.mjs` and commit `THIRD_PARTY_NOTICES.md`. `node scripts/third-party-notices.mjs --check` says whether it is current.

## Committing

One short line with a conventional prefix, no body: `feat(vault): keystore`, `fix(org): router tie`, `docs: glossary`.

Ordinary contributors use ordinary git and open a pull request. Several agents can share one checkout; in that setting commit only your own paths and never run `git add -A`, `git stash`, `git reset`, `git checkout` or anything that rewrites history:

```
scripts/agent-commit.sh "feat(vault): keystore" packages/vault tickets
```

The script takes a lock, commits only the paths you name and adds the attribution trailer. Do not push from a shared checkout; the orchestrator does. The rules are in the [working protocol](../engineering/agent-protocol.md).

## Before you commit

```
npm run typecheck -- <pkg>
npx vitest run packages/<pkg>
npx eslint packages/<pkg>
npx prettier --write packages/<pkg> <your ticket files>
npm run check:secrets
```

## Using Claude Code on the repository

`.claude/skills/` holds skills for contributors (`hades-dev`, `hades-tickets`, `hades-security-invariants`, `hades-skill-authoring`, `hades-add-department`, `hades-license-policy`), `.claude/agents/` holds a security reviewer, and `/next-ticket` finds the next unblocked ticket and starts it. The skills are guidance, not enforcement: the checks above are what stops a bad change.

## Troubleshooting

| Symptom                                                    | Likely cause and fix                                                                                                                |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `Cannot find module 'node:sqlite'`                         | Node is older than 22. Use the version in `.nvmrc`.                                                                                 |
| A test fails only for you, in a package you did not touch  | Another agent may be mid-edit in the shared tree. Re-run after they commit, or test your package alone.                             |
| `npm run check:secrets` fails                              | A complete provider-format token is in a file. Rebuild the literal from parts at runtime.                                           |
| `npm run check:license` fails                              | A copyleft identifier or license text, a vendored directory without `ORIGIN.json`, or a pack skill without a permissive `license:`. |
| `npm run check:tickets` fails                              | A `done` ticket has an unticked box, or the index is stale. Run `npm run tickets -- index`.                                         |
| `hades` exits 3                                            | No config in that home yet. Run `hades init`.                                                                                       |
| `hades` exits 4                                            | vaultd is not running. Run `hades vault start`.                                                                                     |
| `hades doctor` warns about a secret-shaped value in config | Move it out; the config must hold no secret.                                                                                        |
