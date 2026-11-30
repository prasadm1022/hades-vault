---
id: HV-036
title: Built-in tools
phase: P1
epic: runtime
area: packages/runtime
status: in-progress
priority: p0
depends_on:
  - HV-031
reuse:
  - mode: adapt
    source: mcp-servers
---

## Goal

Filesystem confined to workspace roots, git, fetch through the egress port, and a memory tool.

## Acceptance criteria

- [ ] Path traversal, symlink escape and case tricks are refused (tests)
- [ ] `git push` and `gh` calls are write-external and need receipts
- [ ] Fetch always goes through the egress port and taints its result

## Progress

- 2026-11-29 in-progress
