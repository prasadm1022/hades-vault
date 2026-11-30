---
id: HV-061
title: hades CLI
phase: P2
epic: interfaces
area: packages/cli
status: done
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

- [x] `hades init` creates a vault and prints the recovery key exactly once
- [x] Every command has `--json`
- [x] Exit codes are documented
- [x] Bundled into one file by `npm run build`

## Progress

- 2026-11-30 in-progress

## Notes

- Done and tested: `init` (recovery key once, config with no secrets, wrong passphrase refused), `doctor`, `vault start|stop|status` (vaultd as a detached process, passphrase on a pipe), `console`, `goal` (always the console source; tainted when typed with no terminal), `inbox`, `approve` and `deny` (approval needs a person at a terminal), `status`, `employees`, `teams`, `skills list`, `audit verify`, `budget`, `kill` and `kill reset`, `run`, `demo`. Every command answers `--json`. Exit codes are in the README and pinned by a test. `npm run build` makes one file that runs from an empty directory (`bundle.test.ts`). 40 tests (plus 32 for the console), one of them a process-level end to end with the production key derivation.
- Not done: nothing has run against a real model (a model call is a `write-external` POST that no built-in role is granted, and there is no CLI to store the key); charters come from the template; TOTP is accepted but vaultd's daemon enrols none; Windows and macOS are untested. See `packages/cli/README.md`, Known gaps.
- Contract findings for other packages (not changed here): org's cards carry a pseudo-tool and args hash that vaultd's approval port refuses, so the CLI carries them as facts (`orgApprovalPort`); a gateway card is honoured only for the run that asked, so org's SOP resume (a new run) cannot redeem it and `run` waits inside the run instead; model calls need their own grant layer. A vaultd `runVaultd()` export would let `vault serve` stop repeating `main.ts`.
- 2026-11-30 done: hades CLI: all commands, --json, documented exit codes, one-file bundle, process-level e2e
