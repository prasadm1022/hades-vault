---
id: HV-035
title: MCP client pool
phase: P1
epic: runtime
area: packages/runtime
status: done
priority: p1
depends_on:
  - HV-031
reuse:
  - mode: reference
    source: opencode
---

## Goal

Connect to stdio MCP servers with the official SDK, map their tools to `ToolSpec` with an action class, and treat their output as untrusted.

## Acceptance criteria

- [x] Integration test against a local fixture MCP server
- [x] Per-server tool allowlist; unclassified tools default to the most restrictive class
- [x] Timeouts and clean shutdown

## Notes

- Tests: test/mcp.test.ts runs the pool against test/fixtures/mcp-server.mjs, a plain .mjs server written with the SDK's McpServer over stdio: allowlist, operator classes with irreversible as the default, untrusted taint, environment hygiene, truncation, timeout, abort, a server that dies mid-call, start-up failure, and shutdown that leaves no child process.
- Stdio transport only; tools only (no resources, prompts or sampling).

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/runtime/test; see Notes
