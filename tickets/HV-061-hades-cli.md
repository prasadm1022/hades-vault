---
id: HV-061
title: hades CLI
phase: P2
epic: interfaces
area: packages/cli
status: in-progress
priority: p0
depends_on:
  - HV-026
  - HV-053
  - HV-049
gate: P2
---

## Goal

`hades init|doctor|vault|goal|inbox|approve|deny|status|employees|teams|skills|audit|budget|kill|run|demo`.

## Acceptance criteria

- [ ] `hades init` creates a vault and prints the recovery key exactly once
- [ ] Every command has `--json`
- [ ] Exit codes are documented
- [ ] Bundled into one file by `npm run build`

## Progress

- 2026-11-30 in-progress
