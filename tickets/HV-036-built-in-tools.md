---
id: HV-036
title: Built-in tools
phase: P1
epic: runtime
area: packages/runtime
status: done
priority: p0
depends_on:
  - HV-031
reuse:
  - mode: reference
    source: mcp-servers
---

## Goal

Filesystem confined to workspace roots, git, fetch through the egress port, and a memory tool.

## Acceptance criteria

- [x] Path traversal, symlink escape and case tricks are refused (tests)
- [x] `git push` and `gh` calls are write-external and need receipts
- [x] Fetch always goes through the egress port and taints its result

## Notes

- Tests: test/path.test.ts (.., absolute paths, prefix lookalikes, file and directory symlinks, chains, loops, dangling links, FIFOs, a swap between check and open, a property test), test/fs-tools.test.ts (each tool against the same escapes, memory, net.fetch, built-in set) and test/git-gh.test.ts (argv, no force, hostile repository config, receipts, real git).
- Gaps: case-insensitive filesystems are tested with a simulated filesystem only; hard links to files outside the workspace are not detected; a directory swapped for a symlink during a call is not fully stopped (the container sandbox is the defence); gh and git push use the host user's credentials, not vault handles.
- git push and mutating gh actions check for the gateway's receipt in the tool as well as in the gateway. net.fetch is executed by vaultd's gateway; the runtime tests show it never runs locally.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/runtime/test; see Notes
