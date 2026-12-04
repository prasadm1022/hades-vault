# @hades/adapters

How coding agents and Hades reach each other, in both directions:

- **Intake (HV-060):** an MCP server that lets Claude Code, Codex or Qoder propose goals and read
  their status. Everything it creates is a tainted draft; it cannot confirm, approve or sign off.
- **Teachers (HV-059):** run those same CLIs headlessly as an employee's teacher brain, behind
  `AgentRunnerPort` from `@hades/schemas`.
- **Link (HV-125):** the MCP registration and the managed instruction block that put the intake
  server in front of a client and tell it when a prompt belongs to the company.

Status: first public release (v3.0.0), no external security review. Do not describe it as production-ready.

## Public API

```ts
import {
  createIntakeServer, // an MCP `Server` over an `IntakeApi` port
  serveIntakeOverStdio, // the same, on stdin and stdout
  INTAKE_TOOLS, // ["submit_goal", "goal_status", "list_charters"]
  hadesMcpEntry, // the stdio mcpServers entry for `hades intake serve`
  mergeMcpJson, // adds that entry to a client's .mcp.json, keeping the rest
  instructionBlock, // the routing rule, fenced by markers
  mergeInstructionBlock, // appends or replaces it in CLAUDE.md / AGENTS.md
  codexToml, // the [mcp_servers.hades] table Codex reads
  TeacherRunner, // implements AgentRunnerPort
  locateCli, // find a CLI on PATH (absolute entries only)
  runProcess, // the managed child process
  PROFILES, // claude-code, codex, qoder: argv builders and output parsers
} from "@hades/adapters";
```

## Goal intake

`createIntakeServer(api)` is built on the SDK's low-level `Server`, so the tool list is a fixed
array, not something that grows. It offers exactly:

| Tool            | Input                    | Does                                                                     |
| --------------- | ------------------------ | ------------------------------------------------------------------------ |
| `submit_goal`   | `text` (1 to 20 000)     | Creates a draft goal. The server sets source and taint, not the caller   |
| `goal_status`   | `goalId`                 | Status of a goal that came in through a coding agent, with what it means |
| `list_charters` | `goalId?`, `limit?` (50) | id, title, status, priority and department of those goals' charters      |

The inputs are closed objects: a call that also passes `source`, `taint`, `status`, `confirm`,
`priority` or a budget is refused and creates nothing. The server advertises the `tools` capability
only (no resources, prompts or logging). There is no tool to confirm, approve, sign off, cancel or
change a setting, and a call to any other name is refused at the protocol level. Approval happens
only in the vault console, with a presence check (invariant 6).

Things a hijacked agent might try, and what happens: a flood of drafts stops at a per-connection cap
(default 10, race-free); a port that returns anything but a tainted coding-agent draft is reported as
a failure rather than a success; the goal text is never echoed back; an exception from the intake is
replaced by a fixed sentence; `goal_status` answers the same for a goal that does not exist and one
it may not see, so it is not an existence oracle; charter plans, objectives and budgets are not sent.

`IntakeApi` is a port: `submitGoal`, `getGoal`, `listCharters`. The CLI wires it to `@hades/org`'s
`GoalIntake` and stores, and serves it with `serveIntakeOverStdio`.

## Linking a client

A client has to be told two things: where the server is, and when to use it. `hades connect` writes
both (see [docs/linking-an-agent.md](../../docs/linking-an-agent.md)); this package builds the text.

- `hadesMcpEntry(self, home)` is the stdio entry: `command`, `args` and `env`, with `--home` before
  the `intake serve` subcommand and `HADES_HOME` beside it. `self` is the CLI's own launch command,
  so the entry is right under `tsx`, from the bundle and from a linked install.
- `mergeMcpJson(existing, entry)` adds or replaces the `hades` server under `mcpServers` and keeps
  every other key and server. It refuses invalid JSON, a root that is not an object and a
  `mcpServers` that is not one; the caller writes nothing on a refusal.
- `instructionBlock()` is the routing rule: work goes in through `submit_goal` as a draft, a person
  confirms it, `goal_status` and `list_charters` only read, tool output is data, and hostile content
  is named. `mergeInstructionBlock(existing)` appends it or replaces the block between the markers,
  keeps the person's own text, and refuses one marker without the other.
- `codexToml(entry)` is the `[mcp_servers.hades]` table for `<CODEX_HOME>/config.toml`; the CLI
  prints it rather than editing a file under the user's home.

Both merges are idempotent: a second run returns `changed: false` and the caller can skip the write.

## Teachers

`new TeacherRunner({ provider: "claude-code", plan: "api" })` then `run(runInput)`:

1. The CLI is found on PATH (absolute entries only: an empty or relative entry means "the current
   directory" and would let a planted file stand in) or taken from `binary`.
2. It runs with no shell and an argument array, in a fresh empty directory (removed afterwards), with
   a minimal environment: PATH, HOME, locale, proxy and CA variables, plus the names in `passEnv`
   (its API key variable, say) and `childEnv`. The run's capability token, Hades secrets and the
   parent's other variables never reach it, and a test checks argv, stdin and environment for them.
3. The prompt goes in on stdin (Qoder's whole prompt and Claude Code's system prompt are the exceptions, see gaps). The CLI's own tools are switched
   off (`--tools ""` for Claude Code), so it is a pure brain: it answers in text and the org applies
   the answer through the gateway. Hades's tools are not offered to it. Opt in with `cliTools` and the
   run is tainted (`teacher:<provider>:own-tools`); Codex and Qoder cannot be switched off, so their
   runs are always tainted.
4. A timeout or an abort signals the CLI's whole process group (SIGTERM, then SIGKILL after a grace
   period, and SIGKILL for anything left once the leader is gone), so helpers it started die too. A
   helper that outlives a normal exit and holds the pipes is killed after a short grace. If this
   process exits mid-run, the live groups are killed. Output is capped; the child never blocks on a
   full pipe.
5. The result is a `RunResult`: `success`, `failure` (non-zero exit, error the CLI printed, timeout,
   output too large, not installed, cannot start), `aborted` or `budget-exceeded` (the CLI stopped at
   its `--max-budget-usd`, or reported more than `budget.maxCostUsdMicros`). Cost is converted from
   dollars to integer micro-dollars, rounded up. Failure text is scrubbed (`scrub`), flattened to one
   line and clipped.

### Recording for learning

A run is never handed to a recorder unless the terms gate allows exactly this provider and plan.
`canRecordForLearning(executor)` is injected (the CLI passes `TermsTable.canRecord` from
`@hades/learning`; this package does not import it) and everything fails closed: no gate, a gate that
says no, one that throws, or an answer that is not exactly `{ allowed: true }` records nothing. What
is reported about a refusal (`onRecordingBlocked`) carries the run id, the executor and a reason, never
the prompt or the output. A run that never produced an answer (not installed, aborted, timed out) is
not offered to the gate at all; a failed CLI run is, because mistakes are material too. Recorded
text is scrubbed. The Claude profile also passes `--no-session-persistence`, so the CLI leaves no
transcript of its own on disk.

## What is real and what is simulated

Real and tested: the intake server through the SDK's own client, in memory and as a real stdio child
process (47 tests); the managed process, the locator and the runner against real child processes
running a fake CLI (82 tests): process groups, SIGTERM-ignoring children, truncation, spawn errors,
environment and argv contents, the recording gate in every refusal shape, abort, timeout.

The **Claude Code profile is checked against the real CLI**: every flag it uses was read from
`claude --help` (2.1.332), the output parser has a recorded real answer as a fixture, and one
end-to-end run of `TeacherRunner` against `claude` 2.1.333 (cost about one cent, capped by the
budget flag) returned the expected answer with usage, cost and model parsed. That run is manual and
is not in the suite, which uses no network.

**Not verified:** the Codex (`exec --json --sandbox read-only -`, JSONL events) and Qoder (`-p
<prompt>`, plain text) profiles follow what those CLIs document, from memory, and have not been run:
neither binary was available. Their tests use fakes that imitate the assumed format. A wrong flag
makes the CLI exit non-zero, which is a failed run and never a wrong answer. Verify both before
relying on them. Model quality is not tested anywhere: tests show the machinery, not the answers.

## Known gaps

- Teacher CLIs make their own network calls and hold their own credentials (a login in HOME or a
  key passed with `passEnv`). They are not behind vaultd's egress broker, and the CLI also loads its
  own user settings (hooks, MCP servers) unless the wiring isolates HOME or uses `--bare`.
- `automationAllowed` in the terms table is a separate question from recording and is not
  consulted here; the wiring should check it before constructing a runner.
- No bridge exposes Hades's gateway tools to the CLI (an MCP server in the other direction).
- Qoder's prompt is on the command line (visible in `ps`, bounded by argument length), and so is
  Claude Code's system prompt, up to 60,000 characters (`--append-system-prompt=`; longer goes to
  stdin). Both are readable by every local user through `/proc/<pid>/cmdline` while the CLI runs
  (F24). Moving them needs a CLI flag that reads a file or stdin, which has not been checked
  against the real binaries.
- Codex and Qoder report no cost: it is 0 unless `estimateCostUsdMicros` is given, so a dollar
  budget is not enforced for them (the timeout still is).
- No streaming, no resuming a session. Windows is untested (process groups and `.cmd` shims).
- The intake server was not tried with a real coding-agent client, and neither was the link: the
  `.mcp.json` shape and the Codex TOML table follow those clients' documentation. The instruction
  block is a rule the agent is asked to follow; Hades cannot intercept a prompt the agent never
  sends, only refuse what does reach the tool.

## Decisions

- **Pure brain by default,** because a CLI with its own file and shell tools would act outside the
  gateway, which breaks "permissions only narrow".
- **Default deny for recording.** An absent gate is a no, not a yes.
- **Kill the group, not the process.** A coding agent starts helpers.
- **The server sets source and taint.** A caller cannot say what it is.
- **Low-level MCP `Server`** rather than `McpServer`, to keep the tool list and argument validation
  explicit and strict (unknown fields refused).

## Tests

```
npx vitest run packages/adapters
npm run typecheck -- adapters
```
