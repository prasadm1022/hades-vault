# ADR 0004: node:sqlite and field encryption

- Status: accepted
- Date: 2026-11-29

## Context

The vault needs local storage with transactions and full-text search, with no native build step so that a single bundled file can run on a plain Node install. Node 22 includes `node:sqlite`, which Node still marks experimental. Whole-file encryption (SQLCipher) needs a native binding that the project does not want to depend on in v0.1. Encrypting individual fields protects the most sensitive data now, but a full-text index over encrypted text cannot work.

## Decision

- Storage is SQLite through `node:sqlite`, behind a thin interface so the backend can change. It uses WAL, FTS5 and idempotent migrations tracked in a version table.
- **Secrets and business data are field-encrypted** with AES-256-GCM. The ciphertext is bound to its table, column and row id as associated data, and each domain has its own key.
- **Artifacts are stored as encrypted blobs** addressed by a keyed hash (an HMAC under the artifacts key), so equal content does not reveal itself through its address.
- **In v0.1, memory and knowledge text is stored in plaintext inside SQLite**, so that FTS5 can index it. This is a documented limit, not a hidden one. Operators are advised to keep the vault folder on a fully encrypted disk or volume.
- The keystore is a separate file. The master key is wrapped by an Argon2id passphrase key and, separately, by a printed recovery key. OS keychain wrappers are later (HV-113).
- A SQLCipher backend, with a migration from the plain one, is planned for a later version (HV-112, deferred).
- Vectors use an embedding interface with a brute-force cosine fallback. An indexed vector store is later (HV-078).

## Consequences

- Anyone who can read the database file can read memory and knowledge text. Table and column names, row counts and timestamps are also visible. [Threat T22](../security/threat-model.md) records this.
- `node:sqlite` may change between Node releases. The thin interface and the storage contract tests limit the blast radius. The repository requires a Node 22 build where the module loads.
- **FTS5 is a compile-time module and not every build has it.** Node 22's bundled SQLite reports no FTS module at all. The memory store therefore creates its index only when the module is present, and searches with a weighted scan when it is not; nothing else about storage depends on FTS5.
- Field encryption means columns that hold secrets or business data cannot be searched with FTS5.
- Upgrading to SQLCipher needs a one-time migration, which is a ticket of its own.
- The vault README must keep saying what is and is not encrypted (HV-018).
