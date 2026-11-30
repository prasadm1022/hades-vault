---
id: HV-035
title: MCP client pool
phase: P1
epic: runtime
area: packages/runtime
status: in-progress
priority: p1
depends_on:
  - HV-031
reuse:
  - mode: adapt
    source: opencode
---

## Goal

Connect to stdio MCP servers with the official SDK, map their tools to `ToolSpec` with an action class, and treat their output as untrusted.

## Acceptance criteria

- [ ] Integration test against a local fixture MCP server
- [ ] Per-server tool allowlist; unclassified tools default to the most restrictive class
- [ ] Timeouts and clean shutdown

## Progress

- 2026-11-29 in-progress
