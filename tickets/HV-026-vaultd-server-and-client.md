---
id: HV-026
title: vaultd server and client
phase: P1
epic: vaultd
area: packages/vaultd
status: done
priority: p0
depends_on:
  - HV-024
  - HV-021
  - HV-022
  - HV-018
gate: P1
---

## Goal

A separate process that holds the keys, speaks a versioned JSON API over a Unix socket (or loopback with a bearer secret on Windows), plus `VaultClient` implementing the ports.

## Acceptance criteria

- [x] The same contract tests run in-process and over the socket
- [x] Malformed and oversized requests are rejected without crashing
- [x] Requests are schema-validated
- [x] The runtime process holds no key material

## Notes

Built: `src/api/` (protocol, server, clients, in-process API surfaces), `src/sqlite-store.ts` (the persistent `Store`, one table in the vault's `vault.sqlite`), `src/daemon.ts` (`startVaultd` on an unlocked `Vault`), `src/main.ts` (the process: passphrase on stdin, ready line on stdout) and `src/passphrase.ts` (presence check against the keystore).

Evidence: `test/contract.test.ts` runs one suite (`contract-suite.ts`) in process, over a Unix socket and over loopback TCP with a bearer secret; `test/server.test.ts` covers malformed, oversized, garbage and out-of-place requests, the 404 for console routes on the runtime listener, bearer/host/origin checks and socket permissions; `test/isolation.test.ts` checks the client's import graph; `test/main.test.ts` runs the daemon as a real child process on a real vault.

Caveats, also in the README: the criterion "the runtime process holds no key material" is checked for the client module's own import graph, the opaque token, and the child-process run. The package index still exports the key-holding classes (a runtime that imports it loads them but never runs them); a client-only entry needs a package split. State rows in `vaultd_kv` are plaintext at rest until `@hades/vault` exposes a field cipher. Unix sockets rely on directory permissions only. Windows (loopback TCP) was not run.

## Progress

- 2026-11-30 done: JSON API v1 over unix socket or loopback+bearer, VaultClient, sqlite store, daemon, contract suite in-process and over sockets
