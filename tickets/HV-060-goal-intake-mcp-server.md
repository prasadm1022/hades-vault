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
- Not done here: the intake is a port (`IntakeApi`). The CLI has to wire it to `GoalIntake` and the org stores and add a command that serves it over stdio (`serveIntakeOverStdio`). Not tried against a real Claude Code, Codex or Qoder client.

## Progress

- 2026-11-30 in-progress
- 2026-11-30 done: intake MCP server: 3 tools only, drafts tainted by the server, SDK client and stdio tests
