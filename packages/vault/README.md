# @hades/vault

Storage and crypto half of the trust kernel: keystore, encrypted blobs, SQLite with field
encryption, secret store, scrubber and a hash-chained audit log. It runs inside `vaultd`; the
agent runtime never imports it and never holds its keys.

Status: pre-release, no external security review. Do not describe it as production-ready.

## Public API

```ts
import { Vault } from "@hades/vault";

const { vault, recoveryKey } = await Vault.create({ dir, passphrase }); // recoveryKey is shown once
const again = await Vault.open({ dir, unlock: { passphrase } }); // or { recoveryKey } or { wrapper }

vault.audit; // AuditLog, implements AuditPort: append, verifyChain, list, latestAnchor, exportJsonl
vault.secrets; // SecretStore: put, rotate, setHosts, delete, list, getMetadata, resolveForHost
vault.blobs; // BlobStore: put, get, has, delete, list, gc
vault.db; // Db: migrate(scope, migrations), transaction, FTS helper; other packages add tables here
vault.scrubber; // Scrubber: scrub(text), sanitize(value), track/untrack, clear
vault.lock(); // zeroes keys, scrubber forgets values; every store then throws LOCKED
vault.close(); // lock + close the database
```

`scrub(text)` is also exported on its own (rules only, no vault values) and
`vault.scrubber.scrub` is a plain `(text) => text` function, so it can be passed wherever a
redaction port is wanted (`EgressOptions.redact`, trace writers, the runtime's `scrubDeep`).

Wiring done by `Vault` so nothing is forgotten: the audit log sanitises `data` and `subject`
through the scrubber before hashing; every stored secret value is fed to the scrubber at open
and on every `put`, `rotate` and `delete`; `lock()` writes `vault.lock` first, then zeroes the
keys. `create` and `open` each write an audit entry (`vault.create`, `vault.unlock` with the
method used). A failed unlock writes nothing: the log is encrypted and there is no key yet.

## On-disk layout

```
<dir>/                  0700
  keystore.json         0600  master key wrapped by the passphrase (Argon2id) and by the recovery key
  vault.sqlite          0600  secrets, audit log, schema_migrations and every other package's tables
  vault.sqlite-wal/-shm 0600  SQLite write-ahead log (same ciphertext as the main file)
  blobs/                0700
    aa/bbbb...          0600  "HVB1" + AES-256-GCM envelope; name = keyed HMAC of the content
```

`Vault.create` refuses a directory that already holds a keystore or a database, and removes what
it wrote if setup fails half way. One vaultd process should own a vault directory: a second
process can open it (SQLite serialises writers) but its scrubber will not learn values the first
one stores until it reopens.

## What is and is not encrypted at rest (v0.1)

Checked by `test/vault.test.ts`, which reads every byte of the directory (database, WAL,
keystore, blobs) while the vault is open and after it is closed.

| Data                                                          | At rest                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Master key                                                    | Encrypted (AES-256-GCM) under a passphrase key and, separately, a recovery key. The recovery key itself is never stored.                                                                                                                                                |
| Secret values, host bindings, descriptions                    | Encrypted together as one sealed payload (secrets domain key, AAD bound to the secret id)                                                                                                                                                                               |
| Blob contents (artifacts)                                     | Encrypted, content-addressed by keyed HMAC                                                                                                                                                                                                                              |
| Audit `data`, `prev_hash`, `hash`, head and checkpoint hashes | Encrypted (audit domain key). Signatures over head and checkpoints are stored as is.                                                                                                                                                                                    |
| Columns written through `FieldCipher`                         | Encrypted, bound to `table.column.rowId`                                                                                                                                                                                                                                |
| **Secret names (paths) and version counters**                 | **Plaintext** (`secrets.path`, also the audit `subject` as `hv-secret://<path>`), plus ids and timestamps                                                                                                                                                               |
| **Audit `seq`, `ts`, `actor`, `action`, `subject`**           | **Plaintext**                                                                                                                                                                                                                                                           |
| **Everything else in `vault.sqlite`**                         | **Plaintext**: schema, `schema_migrations`, any column a package did not pass through `FieldCipher`                                                                                                                                                                     |
| **FTS5 indexes (memory, knowledge text)**                     | **Plaintext.** FTS5 must see the words to index them, so any text placed in an FTS table is readable by anyone who can read `vault.sqlite`. Full-database encryption (SQLCipher) is a later ticket (HV-112). Do not put text you need hidden at rest into an FTS table. |
| File sizes, number of blobs, directory layout, access times   | Visible to anyone with filesystem access                                                                                                                                                                                                                                |
| Memory while unlocked                                         | Decrypted values exist in this process, and the scrubber holds every secret value (and its encodings) until `lock()`. JavaScript strings cannot be wiped. Swap and core dumps are out of scope.                                                                         |

Disk-level encryption (LUKS, FileVault, BitLocker) is still recommended in v0.1.

## The scrubber

Two layers, both applied by `scrub`:

1. **Exact match of every vault-held value** (the guarantee). Each value is matched in raw,
   base64, base64url (all three byte alignments, so a value inside a longer blob is found),
   URL-encoded (standard, lowercase, strict, form-style, twice-encoded, every byte), hex (both
   cases) and JSON-escaped (also `\/` and `\uXXXX`) forms. Matching runs over a view with
   whitespace and invisible characters removed, so a value split across spaces, lines or
   zero-width characters is still found. One Aho-Corasick automaton covers every variant of every
   secret. Values rotated away or deleted stay redacted until `clear()`.
2. **63 shape rules** in `src/rules.ts`: cloud keys (AWS, GCP, Azure, DigitalOcean), source and
   package hosts (GitHub, GitLab, npm, PyPI, RubyGems, Docker Hub), SaaS tokens (Slack, Stripe,
   Twilio, SendGrid, Mailgun and others), model keys (`sk-ant-`, `sk-`), JWTs, PEM and PGP
   private keys, credentials inside URLs and connection strings, `Bearer` and `Authorization`
   headers, and high-entropy values assigned to `password`, `secret`, `token`, `api_key` and
   similar. Best effort, for secrets the vault does not hold.

Output replaces what matched with `[REDACTED:<rule>]` and leaves the rest alone (`password=` stays,
its value goes). The function is idempotent (existing markers are opaque; the scan repeats until
stable; if it cannot settle the text is withheld as `[REDACTED:unscrubbable]`) and linear in the
size of the text; both are tested on adversarial 1 MB inputs.

Provenance: the rules were written from scratch from vendors' public token-format documentation.
No rule text, regular expression or test data was copied from gitleaks or any other scanner, so
there is no `ORIGIN.json`. The fixtures are synthetic and the formats are from memory: a passing
fixture shows the rule matches the shape it was written for, not that a vendor has not changed it.

## What is real and what is simulated

Real: AES-256-GCM, HKDF, Argon2id (hash-wasm), ed25519, node:sqlite with WAL and secure_delete,
atomic file writes, the whole scrubber. Simulated or absent: nothing in this package is
simulated, but several things are not built (see below).

## Known gaps

- No SQLCipher: most of `vault.sqlite` is plaintext apart from the fields listed above (HV-112).
- No OS keychain wrapper yet (HV-113); `Unlock` accepts a `KeyWrapper` for it.
- No passphrase change or recovery-key rotation through `Vault` (the `rewrap` primitive exists).
- Failed unlock attempts are not recorded (nothing can be written without the key) and are not
  rate limited here; vaultd rate limits approvals, not vault unlocks.
- Scrubber limits: secrets re-encoded in other ways (double base64, encryption, character
  substitution, homoglyphs, Unicode normalisation), split by anything other than whitespace or
  invisible characters, or with fewer than 8 non-whitespace characters (their encodings are
  still matched). A 32 KiB secret costs about 170 MB of heap and 0.3 s to index while tracked;
  typical secrets cost kilobytes. The generic assignment rule is a heuristic and misses
  low-entropy passwords (`password=hunter2`), which only exact match can catch.
- A second process on the same directory does not see new secret values in its scrubber.

## Decisions

- **Exact match is the guarantee, rules are a net.** A rule can miss; an exact value cannot.
- **Squeezed matching.** Whitespace and invisible characters are dropped from both the text and
  the patterns, which catches split values at the price of matching a value that appears with
  whitespace between its characters in unrelated text. For values of 8 or more characters that
  is a negligible false-positive rate.
- **Fixed-point scrubbing.** Replacing one token can expose its neighbour (a left boundary that
  only holds after the replacement). Repeating until stable makes the result idempotent by
  construction and is cheap, because a second pass only runs when the first changed something.
- **Hand-written PEM matcher.** A lazy regex between BEGIN and END rescans to the end of the text
  from every unterminated BEGIN; the matcher caches its END search per label and stays linear.
- **Retired values stay redacted** for the life of the process (at most 256): an old credential
  in a log is still a leaked credential.
- **Fail closed on `lock()` and on failed setup:** keys are zeroed even if the log cannot be
  written, and a vault whose creation fails leaves no files behind.

## Tests

```
npx vitest run packages/vault
npm run typecheck -- vault
```

Tests are deterministic: temporary directories, the unsafe test KDF parameters (fast Argon2id,
only accepted with the explicit `unsafeTestKdf` token), no network. Timing assertions in the
scrubber tests are generous multiples of the measured cost and compare scaling, not speed.
