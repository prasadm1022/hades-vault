---
id: HV-047
title: Org and work stores
phase: P2
epic: org
area: packages/org
status: done
priority: p0
depends_on:
  - HV-003
  - HV-014
gate: P2
---

## Goal

Repositories for goals, charters, tickets, employees, teams and budgets, as an interface with in-memory and SQLite implementations.

## Acceptance criteria

- [x] Both implementations pass one shared contract test suite
- [x] Migrations are idempotent
- [x] Writes are transactional

## Notes

- Tests: test/store.contract.test.ts runs one suite against MemoryOrgStore and SqliteOrgStore (round trips returning copies, filters, invalid records refused, atomic commit, rollback, nested scopes, org-local records); the SQLite block adds idempotent migrations across reopen, two handles on one file, a corrupted row failing closed, and a filter field that is not an identifier.
- Gap: SqliteOrgStore opens its own node:sqlite file. It is not the vault database and its rows are plaintext JSON, so goal text and charters are readable by anyone who can read the file.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/org/test; see Notes
