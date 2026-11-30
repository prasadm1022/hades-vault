---
id: HV-014
title: SQLite storage layer
phase: P1
epic: vault
area: packages/vault
status: done
priority: p0
depends_on:
  - HV-012
---

## Goal

node:sqlite with WAL, FTS5, migrations and field-level encryption for sensitive columns.

## Acceptance criteria

- [x] Idempotent migrations with a version table
- [x] Field encryption helper binds ciphertext to table, column and row id as associated data
- [x] Documented limit: memory and knowledge text is indexed in plaintext until SQLCipher lands (HV-112)

## Notes

node:sqlite is experimental in Node 22 but stable enough for v0.1; keep it behind a thin interface.

## Progress

- 2026-11-30 in-progress
- 2026-11-30 done: scoped idempotent migrations, WAL, FieldCipher with row binding, FTS5 plaintext limit documented
