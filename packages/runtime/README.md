# @hades/runtime

The agent runtime: provider adapters, the tool loop, the model router, MCP client pool, built-in
tools, context compaction, cost accounting and the run event stream. It implements
`AgentRunnerPort` and `ModelPort` from `@hades/schemas`. It never holds a secret: it holds
handles and a capability token, and every side effect goes through the gateway port.

Status: first public release (v3.0.0), no external security review. Do not describe it as production-ready.

## Public API

Import only from `@hades/runtime`.

```ts
import {
  AgentRunner,
  ModelRouter,
  ToolRegistry,
  createBuiltinTools,
  AnthropicProvider,
} from "@hades/runtime";

const router = new ModelRouter({ routes, policy: { defaultTier: "teacher" }, clock, pricing });
const runner = new AgentRunner({ models: router, tools: new ToolRegistry(tools), gateway, sink });
const result = await runner.run(runInput); // AgentRunResult: outcome, reason, usage, costUsdMicros, taint, pendingCardId
```

| Area      | Exports                                                                                                                                              |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Providers | `Provider`, `AnthropicProvider`, `OpenAICompatibleProvider`, `ScriptedProvider`, `ReplayProvider`, `RecordingProvider`, `withRetry`, `ProviderError` |
| Wire      | `requestToAnthropic`, `responseFromAnthropic`, `requestToOpenAI`, `responseFromOpenAI` and the message and usage converters, `ToolNameCodec`         |
| Loop      | `AgentRunner`, `RunExtras`, `FailureGuard`, `pruneTools`                                                                                             |
| Router    | `ModelRouter` (implements `ModelPort`), `selectRoutes` (pure), `RouteHealth`, `TIER_RANK`, `NoRouteError`, `AllRoutesFailedError`                    |
| Tools     | `ToolRegistry`, `createBuiltinTools`, `createFsTools`, `createGitTool`, `createGhTool`, `createNetFetchTool`, `createMemoryTools`, `createExecTool`  |
| Safety    | `PathGuard`, `SandboxPolicy`, `DockerSandbox`, `patternScrubber`, `composeScrubbers`, `wrapUntrusted`, `RUNTIME_SYSTEM_NOTE`                         |
| MCP       | `McpPool`, `McpServerConfig`, `MOST_RESTRICTIVE_CLASS`                                                                                               |
| Cost      | `PricingTable`, `SpendLedger`, `checkMonthlyBudget`, `projectMonthEnd`                                                                               |
| Context   | `compactMessages`, `expandArchive`, `ContextArchive`, `createArchiveTool` (`search_archive`)                                                         |
| Events    | `RUN_EVENT_TYPES`, `RunEvent`, `RunEventSink`, `MemoryEventSink`, `fanOut`, `scrubDeep`                                                              |

## How one run works

1. The input is validated with zod. Malformed input throws; it is a caller bug, not a run outcome.
2. Before any model call the runner checks that every offered tool has an implementation and that
   every route the tier could reach has a price. Either gap fails the run before spending anything.
3. Each turn: optional compaction, optional tool pruning, one routed model call, cost recorded.
4. Each `tool_use` becomes a gateway decision. `vault` tools run inside vaultd through
   `gateway.invoke`; `local` tools ask `gateway.authorize` first and run in the runtime only on
   `allow`, with the constraints (roots, hosts) the gateway returned, then `gateway.report` the
   outcome. If the report cannot be delivered the result is withheld and the run stops.
5. Results are scrubbed, clipped, wrapped in the untrusted envelope when they came from outside the
   trust boundary, merged into the run's taint, and fed back. Calls from one turn run in parallel
   (default 4 at a time) and are answered in call order.
6. The run ends on `end_turn`, the turn, tool-call or cost budget, an abort, a needs-approval stop,
   the failure guard, or a provider failure. Budgets are checked before the work they would pay for.

Approvals: a `needs-approval` outcome stops the run and returns the card id in `pendingCardId`.
With an `ApprovalPort` the run instead waits until a human decides the card, then retries the same
call once with `approvalCardId`. The runtime never redeems a card or builds a receipt; the gateway
does both. A denied, expired, consumed or still pending card ends that call, not the run.

## Run events

Every run emits a typed, ordered stream through a `RunEventSink`. `seq` starts at 0 and rises by one;
the first event is `run-start` and the last is `run-end`, once each, whatever the outcome. Every
`tool-call` is answered by exactly one `tool-result` with the same `callId`. Strings that can carry
tool output or model text are scrubbed before they are put in an event, so events are safe to
persist; the learning plane builds traces from them without touching the loop.

| Type          | Meaning                                                                                  |
| ------------- | ---------------------------------------------------------------------------------------- |
| `run-start`   | The run began: employee, ticket, task type, tier, offered tool names, starting taint     |
| `model-call`  | One model call finished, ok or not: provider, model, stop reason, usage, cost, tool uses |
| `tool-call`   | The model asked for a tool; scrubbed arguments; `vault` or `local` executor              |
| `tool-result` | How a call ended: `ok`, `error`, `denied` or `needs-approval`, scrubbed summary, taint   |
| `approval`    | A card was hit, waited on or decided (`pending`, `waiting`, `approved`, `denied`, ...)   |
| `taint`       | The run's taint grew, with the tool and call that caused it                              |
| `usage`       | Cumulative usage and cost after a model call                                             |
| `compaction`  | Context was archived; the archive ids are retrievable with `search_archive`              |
| `guard`       | The failure guard stopped the run (repeated identical failures or denials)               |
| `run-end`     | The run finished: outcome, reason, totals, taint, scrubbed final text, pending card id   |

## What is real and what is simulated

Real: the wire conversions (Anthropic Messages and OpenAI chat completions, both directions,
tested against recorded payloads and round-trip properties); retry with exponential backoff, jitter
and `Retry-After`; the loop, budgets, abort, taint, envelope, scrubbing, guard, pruning and
compaction; the router and its health tracking; the MCP pool over real stdio child processes with
the official SDK (tested against a fixture server); the path guard against real symlinks and
directories; the file tools; `git` and `gh` argv construction and config scanning.

Simulated or not exercised here:

- All provider tests use `ScriptedProvider`, `ReplayProvider` or a fake egress port. Nothing in
  the tests calls a model. Gate suites on scripted providers test the machinery, not model quality.
- `DockerSandbox` builds the real `docker run` argv and is tested with a fake command runner. It
  has not been run against a Docker daemon in this repository's tests.
- `git`, `gh` and `exec.run` tests use a fake `CommandRunner` for argv and policy; a small set of
  git tests run real `git` in a temp directory when the binary is present.
- Memory, the egress port, the gateway and the approval port are ports: tests use fakes. The CLI
  wires the real ones.
- The pricing table is data, not a quote. Every entry is flagged `verify: true`, with its source
  and as-of date. Verify each figure against the provider's pricing page before relying on it;
  budget enforcement is only as good as these numbers. An unknown model fails loudly and is never
  guessed.

## Decisions

- **The IR is the schemas package's `Message`.** Conversions are pure and lossless in both
  directions. Taint is runtime state and never goes on the wire.
- **Money is integer micro-dollars,** computed with bigint and rounded up, so a budget check is never
  optimistic. Floats never touch a price.
- **Tools declare an executor.** `vault` (gateway runs it), `local` (runtime runs it after
  `authorize`), `internal` (only `search_archive`, a read of the run's own archive). A tool's own
  `actionClass` is documentation; the gateway's catalog is authoritative.
- **Untrusted by default for anything third-party.** MCP results, `gh`, `net.fetch` and files under
  configured prefixes taint the run and reach the model only inside a nonce-marked envelope; marker
  text inside content is defanged.
- **A scrape preflight can be injected.** `AgentRunnerOptions.scrapePreflight(host, ctx)` is asked
  once per host a call is about to touch (any `net.fetch`, browser or crawl tool, and any tool given
  a named URL argument), before the gateway, so a refused host reaches no vaultd and opens no card.
  The runtime holds no policy and imports nothing from packs: the CLI wires the site-terms register.
  Default: none, which allows. A throw or any answer but exactly `{ allow: true }` refuses; hosts are
  read with the URL parser only (`https://ok.example@other.example/` is `other.example`); a web tool
  with no readable URL is asked about the empty host. (`src/tools/preflight.ts`, `preflight.test.ts`)
- **The router is a pure function plus a circuit breaker.** `selectRoutes` returns an ordered list
  and is table-tested. A task type can only raise the tier. Fallback moves toward more capable tiers.
  Only `ProviderError` falls back; any other error is a bug and is not hidden behind another model.
  The router keeps no per-employee state, so a graduation change applies on the next run.
- **Exec is never silent.** Without a sandbox the call is presented to the gateway as
  `exec.unsandboxed`, an unknown name, so it is irreversible and needs a card; the tool also refuses
  to run on the host unless the gateway consumed a receipt for the call.
- **Paths are canonicalised, never prefix-matched.** `..` is refused even when it would stay inside;
  containment is checked on real paths with `path.relative`; case folding follows each root's real
  filesystem behaviour; files open with `O_NOFOLLOW` and are re-checked through `/proc/self/fd`.
- **External writes need a receipt twice.** `git push` and `gh` are classed `write-external`, so the
  gateway asks for a card and consumes a receipt. The tools check `receiptId` themselves as well
  (push, `gh pr/issue create` and `comment`) and refuse without one. `push` takes a named remote and
  a plain branch name, never a URL or refspec (`+main` forces, `:main` deletes), and there is no
  force option at all. `git` also scans a repository's own config and refuses one that names a
  program git could run (fsmonitor, filters, credential helpers, includes, `url.*.insteadOf`), and
  hooks are disabled. `gh create` and `comment` must name `repo`, so the approval says where the
  write goes.
- **A push is bound to where it goes (F6).** The file tools refuse to write, edit or delete anything
  under a `.git` directory (or named `.git`, by name or through a link), because `.git/config` holds
  remotes and hooks. Before the gateway sees a push, the git tool's `gatewayName` asks git for the
  remote's push URL (`git remote get-url --push`, from an absolute `cwd`) and puts it in the call as
  `remoteUrl`, replacing anything the model wrote, so the receipt's argument hash covers it. vaultd
  refuses a push with no URL, with credentials in it, `ext::`, an unknown scheme or a relative path;
  a network push needs a grant that names the URL's host, and a local remote must be inside the
  roots. `execute` resolves the URL again and refuses if it changed or was never bound, and checks
  the host against the grant's `hosts` itself. Git runs with `GIT_CONFIG_GLOBAL=/dev/null`,
  `GIT_CONFIG_NOSYSTEM=1` and `HOME=/dev/null` (so no credential helper, `.netrc` or user
  `insteadOf`); an ssh push the operator allowed an agent socket for keeps `HOME` for known_hosts.
- **A directory laid out like a repository is not one (F15).** Git finds a bare repository by its
  layout (`HEAD`, `objects/`, `refs/`, `config`), and the file tools can write all of those names
  anywhere in the roots: only `.git` is blocked. A bare repository built that way carried two
  `pushurl`s, so `git remote get-url --push` named the one inside the roots while `git push` also
  sent to the one outside. Every git call (the push URL lookup and the config scan included) now
  runs with `safe.bareRepository=explicit`, set through `GIT_CONFIG_COUNT` so the model cannot
  change it, and the tool refuses to run on a git older than 2.38, which would ignore the key. The
  push URL is read with `--all` and a remote with more than one push URL (or, with no `pushurl`, more
  than one `url`) is not bound or pushed to. A config scan that fails is a refusal, not a pass.
- **A local push target is not trusted because it is local (F16).** For a push to a local path git
  starts `receive-pack` inside the target and drops our `-c` overrides, so the target's own config
  applies there; `core.alternateRefsCommand` is a shell command. Local-path push targets are off by
  default (`allowLocalPush`, set by tests and demos, not by the CLI). When on, the target must be a
  plain repository directory (no `.git` file or link, no `objects/info/alternates`), its config may
  hold only layout keys and receive deny switches, and it may hold no executable hook that is not
  a `.sample`. The check reads the config with `git config --file`, which runs nothing. A target
  swapped between that check and the push is not covered; the default (off) is the control.
- **Nothing reaches into a `.git` directory, and a push is one explicit refspec (F20).** `git mv`
  renames on disk before it checks the index, so `git mv -- evil sub/.git` planted a repository the
  model had written with the file tool (`HEAD`, `refs/`, `objects/`, `config`), and its config then
  drove git: `extensions.partialclone` with a promisor remote made a read-only `git log` fetch from
  a URL of the model's choosing, and `remote.<name>.push = +refs/heads/*:refs/heads/*` turned
  `git push origin main` into a force-push (git takes a bare branch name's destination and its `+`
  from a matching `remote.<name>.push`; a mirror remote deleted the target's other branches). The
  git tool now refuses any `cwd` or path with a `.git` segment (`hasGitSegment`, shared with the
  file tools: case, trailing dots and spaces, `git~1`, an NTFS stream suffix, and the zero-width
  characters HFS+ ignores), the config scan also refuses `extensions.partialclone`, promisor and
  mirror remotes, `core.worktree`, `http.*`, `protocol.*`, `submodule.*.update` and the push keys
  that widen a push, git runs with `GIT_NO_LAZY_FETCH`, and `push` needs both a remote and a branch
  and sends exactly `refs/heads/<branch>:refs/heads/<branch>` with `--no-follow-tags` and
  `--recurse-submodules=no`. There is no way to push a tag.
- **`gh` runs git, so it gets the git tool's rules (F21).** `gh` finds the repository by running git
  in `cwd`, and git runs what a repository's config names. The gh tool now refuses a git older than
  2.38, a `cwd` with a `.git` segment and a repository the config scan refuses (a directory that is
  not a repository is fine, since `--repo` works anywhere), and gives its git children the git
  tool's switches through the environment (`GIT_CHILD_ENV`: no hooks or fsmonitor, no user or
  system config, no bare-repository guessing, no prompts, no lazy fetch). It keeps the real `HOME`,
  because the `gh` login lives there. With prompts off, `gh pr create` is believed not to push a branch
  (gh's own behaviour, not enforced here and not tested against the real `gh`).
- **`git` paths are relative to `cwd`,** as in git itself, and must stay inside both the granted
  roots and the repository directory. File tools take paths relative to the first root.
- **MCP servers are third-party code.** Only allowlisted tools exist; the action class comes from the
  operator's config and defaults to `irreversible`; credential-looking environment names are refused.
- **The guard is conservative.** Three identical failures or five denials in a row stop the run with
  reason `loop-guard` so the org layer can escalate instead of paying for more turns.
- **Compaction is reversible.** Old turns move whole into an archive; `expandArchive` restores the
  original conversation exactly; the model can pull details back with `search_archive`.
- **Fail closed.** A throwing scrubber redacts everything; a bug in a provider fails the run; an
  unreachable gateway stops the run.

## Known gaps

- No streaming: each model call is one request and one response.
- Token counts for compaction and cost caps use a rough 4-characters-per-token estimate. Billing
  uses the provider's reported usage.
- The path guard cannot stop an attacker who can swap a directory for a symlink between the check
  and the open. The container sandbox is the defence there. The `/proc` re-check is Linux only; the
  guard has not been tested on Windows or macOS. A hard link inside the workspace to a file outside
  it looks like any other file, so it is not detected. Case-insensitive filesystems are tested with
  a simulated filesystem, because the test machine's is case-sensitive.
- `git push` uses the ssh agent only when `forwardSshAuthSock` is set (never git credential helpers
  or `.netrc`, F6); `gh` still uses the `gh` login in `$HOME`. A push needs an absolute `cwd`: the
  roots are not known before the gateway answers, so a relative one cannot be resolved and the
  push is refused. There is no move tool; `fs.write`, `fs.edit` and `fs.delete` are the writers.
  The child environment is minimal, but the vault does not inject these credentials by handle; that
  needs a vaultd credential helper. `gh` reads its token from `$HOME` too, and its git children see
  `~/.netrc` through that `HOME` (the git tool sets `HOME=/dev/null`; gh cannot).
- The `git` tool needs git 2.38 or newer (`safe.bareRepository`) and works in working trees only: a
  bare repository, or a directory that merely looks like one, is refused. With `allowLocalPush` on,
  a target changed between the check of its files and the push is not caught (a race the default of
  off avoids). The target allowlist is a short list of keys: a target with a `gc.*` or other
  setting is refused, which is stricter than it needs to be. The denylist for a repository's own
  config is a list of known keys, not a proof: a key git adds later that runs a program or reaches a
  host would not be on it. The `-c` overrides, `GIT_NO_LAZY_FETCH` and the fixed push refspec are the
  second lock for the cases found so far, and a repository the operator did not make should be run
  in a container.
- `.git` is refused by name. A filesystem that folds names some other way than the ones listed in
  `hasGitSegment` (a short name other than `git~1`, say) is not covered, and the tools have only
  been run on Linux.
- `net.fetch` is executed by vaultd's gateway. The runtime only declares the tool; whether every
  fetch really goes through the egress broker is vaultd's to test.
- The scrape preflight sees the host a call asks for, not where a redirect ends up: `net.fetch` runs
  in vaultd, whose egress allowlist is the only check on a redirect target.
- MCP: stdio transport only, tools only. No resources, prompts, sampling or list-changed handling.
- No automatic provider-side prompt caching control; cache tokens are priced when reported.
- `search_archive` ranks by keyword overlap, not embeddings.
- Pricing is unverified (see above) and covers only the models listed in `src/cost/pricing.json`.

## Running the tests

```
npm run typecheck -- runtime
npx vitest run packages/runtime
npx eslint packages/runtime && npx prettier --check packages/runtime
```

Tests are deterministic: scripted providers, injected clocks and ids, fake runners, no network. The
MCP test starts a local fixture server (`test/fixtures/mcp-server.mjs`) as a child process.
