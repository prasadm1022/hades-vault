---
id: HV-060
title: Goal-intake MCP server
phase: P2
epic: adapters
area: packages/adapters
status: in-progress
priority: p1
depends_on:
  - HV-049
---

## Goal

An MCP server so Claude Code, Codex or Qoder can submit goals and read status. Everything submitted is a tainted draft.

## Acceptance criteria

- [ ] Only `submit_goal` (draft) and read-only status tools exist
- [ ] No tool can confirm, approve or sign off
- [ ] Integration test with the MCP SDK client

## Progress

- 2026-11-30 in-progress
