---
id: HV-060
title: Goal-intake MCP server
phase: P2
epic: adapters
area: packages/adapters
status: done
priority: p1
depends_on:
  - HV-049
---

## Goal

An MCP server so Claude Code, Codex or Qoder can submit goals and read status. Everything submitted is a tainted draft.

## Acceptance criteria

- [x] Only `submit_goal` (draft) and read-only status tools exist
- [x] No tool can confirm, approve or sign off
- [x] Integration test with the MCP SDK client

## Notes

- Code: `packages/adapters/src/intake/server.ts` (low-level SDK `Server`, tools only); tests: `packages/adapters/test/intake.test.ts` (47 tests) with the SDK's `Client` over an in-memory transport, plus one run as a real stdio child process (`test/fixtures/intake-server.ts`).
- The tool list is asserted to be exactly `goal_status`, `list_charters`, `submit_goal`, each with a closed input schema (`additionalProperties: false`; the only fields are `text`, `goalId`, `limit`), and the server advertises the `tools` capability only (no resources, prompts, logging). Calls to `confirm_goal`, `approve_charter`, `sign_off`, `set_setting`, `__proto__` and others are refused at the protocol level and never reach the intake.
- `submit_goal` sets `source: "coding-agent"` and the tainted label itself; passing `source`, `taint`, `status`, `confirm`, `priority` or a budget is refused with no side effect. A port that answers with anything but a tainted coding-agent draft is reported as a failure, not a success. A per-connection cap on drafts (default 10, race-free) limits flooding.
- Readers show a coding-agent goal's status and its charters' id, title, status, priority and department only (no goal text, objectives or budget), and answer identically for a goal that does not exist and one the channel may not see.
- CLI wiring (done in `packages/cli`: `src/intake.ts`, `src/cmd/intake.ts`, `hades intake serve [--max-drafts <n>]`): org's `GoalIntake` is the `IntakeApi`. Each submission is stored with `source: "coding-agent"` and the tainted label, then a charter is proposed and a confirmation card raised so the draft reaches a person; only that person can decide it (vault console, or `hades approve` at a terminal with the passphrase). The serving process connects to vaultd with the runtime endpoint only, so it holds no console endpoint. Stdout is the protocol: `--json` and a bare `hades intake` are usage errors, and diagnostics go to stderr. Tests: `test/intake.test.ts` (5, the SDK client over an in-memory transport against a real vaultd and org store: three tools only, forged source or taint refused, the card pending until a person approves, a console goal invisible to the agent, the draft cap) and `test/intake-stdio.test.ts` (1, `intake serve` as a real child process on real stdio: stdout holds only JSON-RPC, a draft and a card result, the process exits 0 when stdin closes).
- Not done: not tried against a real Claude Code, Codex or Qoder client. The proposed charter is the deterministic template unless the CLI is given a planner model (`CliContext.model`; none by default).

## Progress

- 2026-11-30 in-progress
- 2026-11-30 done: intake MCP server: 3 tools only, drafts tainted by the server, SDK client and stdio tests
- 2026-12-03 done: CLI wiring: hades intake serve over stdio, tainted drafts and a card for a person to decide
