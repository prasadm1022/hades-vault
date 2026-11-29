---
id: HV-026
title: vaultd server and client
phase: P1
epic: vaultd
area: packages/vaultd
status: todo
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

- [ ] The same contract tests run in-process and over the socket
- [ ] Malformed and oversized requests are rejected without crashing
- [ ] Requests are schema-validated
- [ ] The runtime process holds no key material
