---
id: HV-018
title: Vault facade
phase: P1
epic: vault
area: packages/vault
status: done
priority: p0
depends_on:
  - HV-013
  - HV-015
  - HV-016
  - HV-017
gate: P1
---

## Goal

A single `Vault.open(dir, unlock)` object that exposes the stores and implements `AuditPort`, ready for vaultd.

## Acceptance criteria

- [x] Opening a vault creates the folder layout, keystore and database
- [x] Integration test: init, unlock, store a secret, write a blob, append audit entries, reopen
- [x] README documents the on-disk layout and what is and is not encrypted

## Delivered

`Vault.create({dir, passphrase})` returns `{vault, recoveryKey}`; `Vault.open({dir, unlock})` takes a passphrase, a recovery key or any `KeyWrapper`; `vault.lock()` and `vault.close()`. The facade wires the audit log's sanitiser and the secret store's value sink to one `Scrubber`. `test/vault.test.ts` also reads every byte of the directory to check the at-rest claims in the README (and found that host bindings are sealed and audit hashes are encrypted, which the old README had wrong).

## Notes

- The signature is `Vault.open({dir, unlock})`, as the orchestrator asked, not `Vault.open(dir, unlock)` as the Goal line says.
- Not included: passphrase change, OS keychain, SQLCipher (HV-112, HV-113), unlock rate limiting.

## Progress

- 2026-11-30 done: facade, create/open/lock, scrubber and audit wiring, reopen integration test, README layout and encryption table
