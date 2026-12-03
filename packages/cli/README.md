# @hades/cli

The `hades` command: set up a vault, start vaultd, give the company a goal, read and decide approval
cards, watch the work, pull the kill switch, and run an offline demo. It is also the place where the
real parts are wired together: vaultd's ports go into org and the agent runtime, and the web console
is mounted. Everything is bundled by `npm run build` into one file, `dist/hades.mjs`.

Status: pre-release, built in one pass, no external security review. Do not describe it as
production-ready.

```
npm run build
node dist/hades.mjs --help            # no install step; Node 22
node dist/hades.mjs demo              # a scripted company, offline
node --import tsx packages/cli/src/main.ts demo     # the same, from source
```

Node prints an `ExperimentalWarning` for `node:sqlite` on stderr; it does not touch stdout. Set
`NODE_NO_WARNINGS=1` to hide it.

## Commands

Every command takes `--json` (one JSON document on stdout, success or failure; `intake serve` is the one exception, because its stdout is the MCP protocol), `--home <dir>` and
`--help`. The home is `--home`, else `$HADES_HOME`, else `~/.hades`.

| Command                                                                                             | What it does                                                                                           |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `init [--workspace <dir>] [--passphrase-stdin]`                                                     | Creates the vault and a config with no secrets; prints the recovery key once                           |
| `doctor`                                                                                            | Checks Node, SQLite, config, permissions, vault, vaultd, kill switch, git and docker                   |
| `vault start\|stop\|status`                                                                         | Starts vaultd as a detached process (passphrase on its stdin), stops it, reports it                    |
| `console [--port <n>]`                                                                              | Serves the approval console on loopback and prints a one-time launch link                              |
| `goal "<text>" [--priority --deadline --budget]`                                                    | Draft goal, proposed charter, and a card that asks you to confirm                                      |
| `inbox [<card>] [--all]`                                                                            | Cards waiting for you, or one card in full, as the vault restated it                                   |
| `approve <card> [--by <name>] [--totp]`                                                             | Approve a card; asks for your passphrase at the terminal                                               |
| `deny <card>`                                                                                       | Deny a card; no passphrase                                                                             |
| `status`                                                                                            | vaultd, kill switch, cards, goals, charters, tickets, runs, this month's budget                        |
| `employees`, `teams`                                                                                | Who works here and in which team                                                                       |
| `skills list`                                                                                       | Installed skills and whether each still verifies                                                       |
| `audit verify [--anchor <seq>:<hash>]`                                                              | Verifies the hash-chained audit log; prints the head to record                                         |
| `audit check [--anchor <seq>:<hash>]`                                                               | Runs the QA pack's four deterministic checks on this vault and company; exit 8 failed, 9 could not run |
| `budget`, `budget set\|raise <dept> <dollars>`                                                      | Show envelopes; set one (at a terminal); ask to raise one (a card)                                     |
| `kill`, `kill reset`                                                                                | Engage the kill switch (no proof); reset it (passphrase, at a terminal)                                |
| `run <ticket> [--max-steps <n>]`                                                                    | Run a ticket through brief, plan, build, verify, review, deliver, retro                                |
| `run <ticket> --teacher <claude-code\|codex\|qoder> --teacher-plan <api\|subscription\|enterprise>` | The stages are done by that coding agent's CLI, headless, behind the terms gate                        |
| `schedule list\|run-due\|enable <sop> --charter <id>\|disable <sop>`                                | Pack schedules: `run-due` (for your cron or systemd timer) opens one ticket per due slot               |
| `intake serve [--max-drafts <n>]`                                                                   | The goal-intake MCP server over stdio for a coding agent: tainted drafts only                          |
| `demo`                                                                                              | A scripted company end to end, offline, in a throwaway vault                                           |

`vault serve` is the daemon itself, started by `vault start`; it reads the passphrase from a pipe and
refuses a terminal. Coding-agent goals arrive only through `intake serve`; `goal` is always the
console source.

## Exit codes

| Code | Name           | Meaning                                                                                           |
| ---- | -------------- | ------------------------------------------------------------------------------------------------- |
| 0    | ok             | The command did what was asked                                                                    |
| 1    | failure        | It ran and failed: a refusal from vaultd or org, bad state, a `doctor` check that fails           |
| 2    | usage          | Unknown command or option, a missing or extra argument, an invalid value                          |
| 3    | notInitialised | No config here yet (run `hades init`), or an unreadable one                                       |
| 4    | unavailable    | vaultd is not running or not reachable (`hades vault start`); also `vault status` when it is down |
| 5    | denied         | The presence check failed, a person was needed and absent, or the kill switch or policy said no   |
| 6    | tampered       | `audit verify` found a broken chain                                                               |
| 7    | waiting        | `run` stopped on something only you can answer: a budget, a card, an escalation, a veto           |
| 8    | auditFailed    | `audit check` ran and at least one of its four checks found a problem                             |
| 9    | auditError     | `audit check` could not run a check (or the vault) and none found a problem                       |
| 130  | interrupted    | Ctrl-C at a prompt                                                                                |

With `--json` the document is `{"ok":true|false,"exit":N,"command":"...","result":{...}}`, or
`{"ok":false,"command":"...","error":{"code","exit","message","hint"}}`. `ok` is true only for exit 0.
Long-running commands (`console`) print `{"event":"listening",...}` first. Prompts go to stderr.
Tests pin both the codes and this README table.

## How it fits together

```
hades (this program)                        vaultd = `hades vault serve`, detached
  init, vault start --passphrase on stdin -->  holds the vault, every key, approvals, the gateway
  goal / run / console  -- runtime endpoint -->   runtime socket (agents)   0600
  approve / deny / kill -- console endpoint -->   console socket (you)      0600
```

- **vaultd is this same file.** `vault start` spawns `node hades.mjs vault serve`; the passphrase
  goes in on stdin, one JSON line comes back when both sockets are up, and the pid and endpoints are
  written to `<home>/run/vaultd.json` (0600; `vault status` never prints a bearer secret).
- **Two endpoints.** A process that runs agents (`goal`, `run`) connects with the runtime endpoint
  only. `approve`, `deny`, `kill` and `console` connect with the console endpoint.
- **The company is org over one SQLite file** (`<home>/org.sqlite`), with vaultd's real ports for
  approvals, audit and tokens. `reconcile` applies every card the vault has decided and org has not
  applied, wherever the person decided it: this terminal, the web console, or the clock. Commands
  that look or decide (`status`, `run`, `approve`, `deny`, and each decision made in `console`) do it. A confirmed charter
  becomes active and is broken into tickets there.
- **`run` parks inside the run.** The runner is given the approval port, so a stage that hits a card
  waits for you in the same run (`hades approve <card>` in another terminal), then retries the call.

## Audit check, site terms, schedules, intake and teachers

- **`audit check`** runs the four checks of the QA pack (`runAuditChecks` from `@hades/packs`): the
  audit chain verifies (`--anchor` catches a cut-off tail), every external write has one matching,
  consumed receipt (the log's `gateway.allow` and `receipt.*` entries, plus vaultd's own
  `receiptCoverage`, which can only make the check stricter), budget invariants hold (org store,
  read only, never created) and the ledger balances (a finance snapshot at `<home>/ledger.json`
  when the company keeps books; nothing here writes one yet). It unlocks the vault in this process
  for the length of the check, like `audit verify`. Exit 0 only when all four ran and passed; 8 when
  any failed; 9 when none failed but one could not run (a failure outranks an error). There is no
  flag to skip, select or add a check, and no tool in the core that edits them.
- **Site terms.** `run` loads `<home>/site-terms.json`, a list of reviews people wrote (host,
  reviewer, date, verdict, terms URL), and gives the runner a `scrapePreflight` built on `ScrapeGate`
  from `@hades/packs`. A skill that declares scraping (a `scrape` or `crawl` tool in `requires.tools`,
  found among the installed, verified skills that cover the ticket's task type, or
  `CliContext.makeSkills`) is refused a host with no entry, a forbidden or unreviewed one, a stale or
  future-dated one, or no readable host; every decision is audited and a refusal never reaches vaultd.
  A register file that is there but wrong stops `run` (exit 1).
- **Schedules.** `schedule run-due` is what your cron or systemd timer calls (this program starts no
  daemon). A pack SOP declares `schedule: "every 6h"` or `"daily 09:00 UTC"`; `dueRuns` in `@hades/org`
  says what is due. Each due slot opens one ticket (`tk_sched_<sop>_<slot>`, so a retry cannot double
  it) under a charter you bound with `schedule enable <sop> --charter <id>` (needs a terminal, an
  active charter of that department); missed slots are reported as a gap, never backfilled; the last
  slot per schedule is in `<home>/schedule-state.json` (0600, a lock file allows one run at a time, a
  damaged file stops the run). Nothing runs the ticket: `hades run <ticket-id>` does.
- **Intake.** `intake serve` serves the goal-intake MCP server on stdin and stdout. Every goal is
  stored as a tainted `coding-agent` draft, a charter is proposed and a card raised; only you can
  decide it, in the console or with `hades approve`. The process holds the runtime endpoint only.
  Stdout is the protocol, so `--json` is refused and diagnostics go to stderr.
- **Teachers.** `run --teacher` needs `--teacher-plan` (never guessed). A terms row that forbids
  automation refuses the run (exit 5). After each run the runner asks learning's `TermsTable`
  whether it may be recorded; the default table approves nothing, so nothing is recorded and each
  run says so. `CliContext.terms` and `CliContext.recordTeacherRun` are where counsel's approvals
  and a learning store plug in.

## Security properties, and where they are tested

| Property                                                                                                                            | Tests                                    |
| ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| The recovery key is printed once, never again, and is in no file, log or later output                                               | `cli.test.ts` (init)                     |
| The config holds no secret and is 0600; `doctor` warns on a secret-shaped value                                                     | `cli.test.ts`                            |
| A wrong passphrase opens nothing and is never echoed                                                                                | `cli.test.ts`, `e2e.test.ts`             |
| No secret from argv: passphrases come from a no-echo prompt or the first line of stdin                                              | `cli.test.ts`, `commands.test.ts`        |
| Approving, resetting the kill switch and setting a budget need a person at a terminal; no flag pipes one in                         | `commands.test.ts`, `e2e.test.ts`        |
| A goal typed with no terminal is tainted; goals are always the console source                                                       | `commands.test.ts`                       |
| Engaging the kill switch needs no proof; resetting it does                                                                          | `commands.test.ts`, `e2e.test.ts`        |
| The agent-running process is given the runtime endpoint only                                                                        | `commands.test.ts` (endpoints)           |
| vaultd is a separate detached process; the passphrase only ever travels on a pipe                                                   | `e2e.test.ts`                            |
| The demo (learning step included) opens no network socket, needs no key, and deletes its vault, even when a step fails              | `demo.test.ts`                           |
| One bundled file runs from an empty directory                                                                                       | `bundle.test.ts`                         |
| `audit check` exits 0 only when all four checks ran and passed; a failure is 8, a check that could not run is 9; no flag skips one  | `audit-check.test.ts`                    |
| A skill that declares scraping reads only hosts with a fresh, allowed review; each refusal is audited and never reaches the gateway | `scrape.test.ts`, `scrape-run.test.ts`   |
| Slot tickets are opened only under a charter a person bound; missed slots are never backfilled; one `run-due` at a time             | `schedule.test.ts`                       |
| A coding agent can only submit a tainted draft; the card is decided only by a person; stdout carries nothing but the protocol       | `intake.test.ts`, `intake-stdio.test.ts` |
| A teacher run is recorded for learning only when the terms table allows that provider and plan; a forbidding row stops it           | `teacher.test.ts`                        |

## What is real and what is simulated

Real: every command, the daemon as a separate process with the production key derivation
(`e2e.test.ts`), vaultd's sockets, org over SQLite, the agent loop and the gateway, the web console
against a real `ConsoleClient`, the bundle.

Simulated: the model. The demo and the `run` tests use a scripted provider, so they show the
machinery and say nothing about model quality. The demo vault uses the test-strength key derivation
(fast, and worthless for a real vault) so the whole story takes about a second; its passphrase is
public. The `deploy.staging` tool only returns a string. Nothing here has run against a real model,
a real provider key, Windows, or macOS.

## The demo

`hades demo` needs no `init`, no key and no network. It makes a throwaway vault and a real vaultd,
then: a console-source goal; a charter you confirm (first with a wrong passphrase, which is refused);
tickets; a budget; a team HR forms; a SOP run per ticket in which the delivery stage asks to deploy,
a cloud-resource action that stops on a card the vault wrote itself until you approve it with a
presence check and the gateway mints a single-use receipt; sign-off; a trace per run; the retro's
lessons; the audit chain and receipt coverage. Then the learning step (`demo-learning.ts`, handed the
live world through `runDemo({ extend })`) shows what the runs left behind: the runs replayed into the
trace recorder, the retro's lesson stored by the lesson book, three more scripted tickets of the same
kind run through vaultd, a candidate skill distilled from them and installed in quarantine, and its
evaluation. Then everything is deleted. The whole story takes about a second and a half.

<!-- demo-transcript -->

```
8. The learning plane (scripted models, synthetic cases: the machinery, not model quality)
   Trace: 7 run(s) recorded, scrubbed with the vault's scrubber and sealed at rest; none read anything from outside, so all may be learned from.
   Lesson (accepted, from the retro): Run the formatter before the linter so the lint run starts from clean files.
   The team does 3 more lint-fix tickets (scripted), each run through vaultd:
   Candidate skill software-development-lint-fix-40350a2c, distilled from 3 successful runs by 3 employee(s):
     1. `fs.read`
     2. `exec.run` with cmd="npm run lint"
     3. `fs.edit` with mode="autofix"
     4. `exec.run` with cmd="npm run lint"
   It starts in quarantine: level quarantine, 0 grants (no tools, no network), text scanned: allow.
   Quarantine evaluation: held-out 10 of 10, injection suite 8 of 8, executor family alibaba, judge family google: passed.
   1 spot check(s) wait for a person to read the sample. Nothing was promoted: moving it up needs two confirmations
   from other employees, that read, and the security lead's signature, a key no agent holds.
```

Run and card ids differ on every run; everything in the block above is checked against the real
transcript by `demo.test.ts`, so it cannot drift. The learning step is scripted end to end: the
models are functions, the ten held-out cases are generated, and the evaluation says nothing about
how a real model would do. It promotes nothing: a promotion needs confirmations from other employees,
a person reading the sample and the security lead's signature, and the demo holds no such key. The
vault's token ceiling lists one reserved class for the demo (cloud resources, for the staging
deploy); a token cannot even ask for money, publishing or the rest.

## Decisions

- **The daemon is the CLI.** One installed file, no second entry point. `vault serve` calls vaultd's
  `runVaultd`, the same start-up sequence its own `main.ts` runs, so there is nothing to keep in step.
- **Human-only is a terminal.** Approvals, kill-switch resets and budgets read the secret from a TTY
  and refuse a pipe, so a script or an agent's shell cannot drive them. The passphrase is still the
  real proof; the terminal rule only stops accidents and unattended callers. `audit verify` and the
  vault commands accept `--passphrase-stdin`, which is how a script hands over a passphrase it knows.
- **A goal with no terminal is tainted** (`cli:no-terminal`), so a coding agent's shell cannot launder
  a goal into a clean console goal. The charter card says so and its runs lose every reserved action.
- **org's cards go to vaultd as they are.** org binds each card to a pseudo-tool name and
  `hashArgs(tool, args)` of the state it is about. vaultd's approval port stores that binding on
  decision cards and never turns it into a receipt (`redeem` takes only gateway tool cards), so the
  CLI passes the port through. org still re-hashes its stored state when it applies a decision.
- **Errors say what this repository wrote.** Library errors with safe messages are shown; anything
  else is "unexpected failure" (`HADES_DEBUG=1` prints a scrubbed stack).

## Known gaps

- **Real models are unproven.** `run` builds an Anthropic provider through vaultd's egress with the
  key by handle, but nothing here has called one. A model call is a POST, which vaultd classes as
  `write-external` and checks against the run's token; no built-in role holds `net.fetch` for the
  provider host, so a real call would be denied until org or vaultd gives model calls their own grant.
  There is also no CLI to store the key (a second process writing the vault does not teach the
  daemon's scrubber the new value; it needs a vaultd route). Charters come from the deterministic
  template, not a model.
- **A card is only honoured for the run that asked.** org's SOP engine resumes a stage in a new run,
  but vaultd refuses a card requested by another run, so `run` waits inside the run instead. If that
  process dies, the card's run is gone with it and the stage starts over with a new card.
- **The console is served by `hades console`, not inside vaultd** (see `@hades/console`).
- `audit verify` unlocks the vault in the CLI process for the length of the check, because the log is
  encrypted and vaultd has no verify route.
- **No TOTP enrolment:** `--totp` is accepted and fails closed until vaultd's daemon enrols a secret.
- Packs and the learning plane are not installed by the CLI (`ctx.makeRoles` is the seam for role
  templates, `ctx.makeSkills` for skills, `ctx.recordTeacherRun` for the learning store). So HR cannot
  staff a marketing team from `hades run`, a scheduled marketing ticket cannot be run there yet, and
  by default no run declares scraping, which leaves the site-terms gate with nothing to refuse until
  a scraping skill is installed. No CLI to install skills or keys (`skills list` trusts no signing
  key, so only unsigned levels verify).
- `schedule` reads SOP definitions from the packs directory of a source checkout (or `ctx.makeSops`);
  a bundled `hades.mjs` has none beside it and says so. Nothing starts `run-due` for you.
- The site-terms gate judges the host a call asks for, not where a redirect ends. A `--teacher` CLI's
  own tools are off and its network is its own: outside vaultd's egress and outside the gate.
- `audit check` runs in this process (it needs the passphrase), not inside vaultd; nothing writes
  `<home>/ledger.json` yet, so the ledger check says "no ledger snapshot" until a finance workflow
  exports one.
- `intake serve` was tried with the MCP SDK's client, in memory and as a child process on real
  stdio; not with a real Claude Code, Codex or Qoder client.
- Two processes on the org SQLite file can collide for a moment; `approve` and `status` retry a
  locked file a few times, `run` does not.
- Windows (loopback TCP, `vault start --tcp`) has not been run.

## Tests

```
npm run typecheck -- cli
npx vitest run packages/cli        # about 15 s: the e2e test spawns real processes and unlocks for real
npx eslint packages/cli && npx prettier --check packages/cli
```

`helpers.ts` gives a scripted terminal (`fakeIo`), a throwaway home and an in-process vaultd with the
state file `vault start` would have written. Commands run in process against that vaultd on real unix
sockets, with the test-strength key derivation; `e2e.test.ts` is the one test that does not.
