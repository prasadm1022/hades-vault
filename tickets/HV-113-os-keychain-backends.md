---
id: HV-113
title: OS keychain backends
phase: P6
epic: hardening
area: packages/vault
status: blocked-external
priority: p2
depends_on:
  - HV-012
---

## Goal

DPAPI, macOS Keychain and libsecret `KeyWrapper` implementations.

## Acceptance criteria

- [ ] Each passes the wrapper contract on its OS

## Notes

Needs each operating system to develop and test against.
