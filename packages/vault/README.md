# @hades/vault

Storage and crypto half of the trust kernel: keystore, encrypted blobs, SQLite with field
encryption, secret store, scrubber and a hash-chained audit log. It runs inside `vaultd`; the
agent runtime never imports it and never holds its keys.

Status: pre-release, no external security review. Do not describe it as production-ready.

## What is and is not encrypted at rest (v0.1)

| Data                                                        | At rest                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Master key                                                  | Encrypted (AES-256-GCM) under a passphrase key and, separately, a recovery key                                                                                                                                                                                          |
| Secret values                                               | Encrypted (secrets domain key, AAD bound to the secret id)                                                                                                                                                                                                              |
| Blob contents (artifacts)                                   | Encrypted, content-addressed by keyed HMAC                                                                                                                                                                                                                              |
| Audit `data` payloads                                       | Encrypted (audit domain key)                                                                                                                                                                                                                                            |
| Columns written through `FieldCipher`                       | Encrypted, bound to `table.column.rowId`                                                                                                                                                                                                                                |
| **Everything else in `vault.sqlite`**                       | **Plaintext**: schema, ids, timestamps, secret names and host bindings, audit actor/action/subject/hashes                                                                                                                                                               |
| **FTS5 indexes (memory, knowledge text)**                   | **Plaintext.** FTS5 must see the words to index them, so any text placed in an FTS table is readable by anyone who can read `vault.sqlite`. Full-database encryption (SQLCipher) is a later ticket (HV-112). Do not put text you need hidden at rest into an FTS table. |
| File sizes, number of blobs, directory layout, access times | Visible to anyone with filesystem access                                                                                                                                                                                                                                |

Disk-level encryption (LUKS, FileVault, BitLocker) is still recommended in v0.1.
