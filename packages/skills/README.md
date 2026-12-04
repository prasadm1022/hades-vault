# @hades/skills

How a skill gets into the company and what it may do once it is there: the `SKILL.md` codec, a
content hash over the whole skill directory, a static scanner, ed25519 signing with a revocation
list, a level-based registry, a progressive-disclosure loader with a router, and an offline
evaluation harness.

Status: first public release (v3.0.0), no external security review. The scanner is a set of text patterns, not a
sandbox, and it does not make an unreviewed skill safe. Do not describe this package as
production-ready.

## Public API

Everything is exported from the package root (`@hades/skills`); a test pins the list.

| Area     | Exports                                                                                                                             |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Codec    | `parseSkillMd`, `serializeSkillMd`, `validateManifest`, `isSpdxExpression`                                                          |
| Files    | `readSkillFiles`, `loadSkillDir`, `loadSkillFromFiles`, `computeContentHash`, `contentHashOfDir`, `DEFAULT_LIMITS`                  |
| Scanner  | `scanSkill`, `ScanPolicy`, `DEFAULT_SCAN_POLICY`, `RULE_IDS`, `frontMatterLineCount`                                                |
| Signing  | `signSkill`, `verifySkill`, `Keyring`, `keyIdFor`, `roleMaySignFor`, `parseSignatureFile`, `serializeSignature`                     |
| Revoking | `signRevocationList`, `RevocationList`                                                                                              |
| Registry | `SkillRegistry` (`install`, `open`, `promote`, `demote`, `pin`, `unpin`, `rollback`, `remove`, `list`, `inspect`, `setRevocations`) |
| Loader   | `SkillLibrary` (`describeAll`, `load`, `route`, `grantLayerFor`), `grantLayer`, `tokenize`                                          |
| Eval     | `runSkillEval`, `completeWith`, `skillSystemPrompt`, `EvalSuite`                                                                    |
| Errors   | `SkillError` with a stable `code` (`scan-blocked`, `signature-required`, `revoked`, `tampered-at-rest`, ...)                        |

The shared types (`SkillManifest`, `SkillLevel`, `ScanFinding`, `SkillRef`, `Grant`) live in
`@hades/schemas`.

## How a skill is judged

A skill is a directory with a `SKILL.md` (YAML front matter, then a markdown body), optional
scripts and references, and an optional `SKILL.sig.json`.

1. **Codec.** Front matter is parsed with YAML aliases, anchors and duplicate keys refused and a
   16 KiB cap. `strict` mode rejects unknown keys (used for everything that is signed);
   `lenient` mode drops them with a warning (used for imports into quarantine). A license, a
   valid name, a semver version and a description of at most 1024 characters are required.
2. **Content hash.** `sha256` over the canonical JSON list of `[path, sha256(bytes)]` for every
   file, sorted by path, with only `SKILL.sig.json` left out. Renames, additions, removals and
   any byte change alter it; the order files are read in does not. Symlinks, devices, oversized
   files, deep trees and path tricks are refused when the directory is read.
3. **Scan.** 19 rules (`RULE_IDS`): remote fetch-and-run, dynamic eval, process spawn, encoded
   blobs, obfuscation, credential reads, environment dumps, exfiltration, undeclared hosts,
   bidirectional controls, hidden Unicode, prompt injection, approval bypass, undeclared
   reserved actions, writes outside the workspace, persistence, unattended money or trading
   loops, binaries. Text is NFKC-normalised and invisible characters are removed before
   matching, so fullwidth letters and zero-width characters do not evade a rule. Findings use
   the shared `ScanFinding` shape and never repeat a blob or a token-like string.
4. **Policy.** The level decides what a finding means:

   | Level                     | Blocks at | Warns at |
   | ------------------------- | --------- | -------- |
   | quarantine                | never     | low      |
   | personal                  | critical  | medium   |
   | team, department, company | high      | low      |

5. **Signature.** Required at team, department and company. See "Keys" below.
6. **Registry.** Files land under `<root>/<level>/<name>/<version>/` with a `state.json` per
   name and level, and one downgrade floor per name in `<root>/floors/<name>.json`. Nothing
   becomes visible until a rename at the end of the install.

## Downgrade floor and rollback

A level's `state.json` forgets a version when it is removed, so on its own it cannot stop an old
signed release from coming back once the newer one is removed or demoted. The registry therefore
also keeps one **floor** per skill name: the highest version ever installed at any level, in
`<root>/floors/<name>.json` (`{ "name", "floor" }`, validated with zod, written to a temp file
and renamed). It sits outside every `<level>/<name>/` directory, so `remove` and `demote` cannot
erase it.

- **What raises it.** Any install, promote or demote that commits, to the version it installs
  when that is higher; a name's first install sets it. Quarantine counts, and so does a version
  that is later revoked, removed or demoted. It is raised just before the state record is
  written, so no version is visible without being covered. `remove` also raises it to the
  highest version its level holds before it deletes anything, which brings a registry that
  predates floors up to date. Equal or lower is a no-op: the floor never goes down.
- **What it refuses.** `install`, and so `promote` and `demote`, which install at the target
  level, refuse a version below the floor with `downgrade`, at any level, on top of the existing
  check against the level's own newest version. Equal is accepted (a demoted release can be
  installed again) and a pre-release of the floor's version is below it. An older release cannot
  be demoted once a newer one has been installed at any level; `remove` it instead.
- **Fails closed.** A missing file means "never recorded". A file that cannot be read, is not
  JSON, has the wrong shape or belongs to another name refuses install, promote, demote and
  remove for that name with `tampered-at-rest`. It is never read as "no floor" and never
  rewritten; a person repairs it. Other names are unaffected, and `rollback` and `pin`, which
  install nothing, keep working.
- **No build metadata (F22).** A version is `major.minor.patch` with an optional pre-release tag.
  `install` refuses `1.0.0+anything` with `invalid-manifest`, at every level. Semver gives build
  metadata no precedence, so `2.0.0+rebuild` compared equal to `2.0.0` in the downgrade checks
  while `version-exists` and revocations compared the string: a signed `2.0.0+rebuild` with other
  content installed beside `2.0.0` and became active, and a revocation of `name@2.0.0` did not name
  it. A rebuild takes a new number. `RevocationList.find` also ignores build metadata when it
  matches, for a caller that checks a skill it did not install. Tests: `test/build-metadata.test.ts`.
- **Raises are serialised.** In one process, `raise` calls for the same name run one after the
  other (across every registry object over the same root), so two installs finishing together
  cannot leave the lower version written last. Another process is not covered (below).
- **Rollback rule.** The floor only goes up and nothing in this API lowers it. `rollback` (like
  `pin`) only chooses among versions still installed at that level, and leaves the floor alone,
  so installs below it are still refused afterwards. A release that was removed or demoted
  cannot come back by install or by rollback; to run that content again, publish it under a
  higher version number and have it signed.

## Keys and revocation

This package never generates, imports, exports, stores or caches a private key. `signSkill` and
`signRevocationList` take a key object from the caller and use it for that call only. A
`Keyring` holds public keys and refuses to hold the same key under two roles.

| Role           | May sign for                        | Held by                                         |
| -------------- | ----------------------------------- | ----------------------------------------------- |
| `org-security` | personal, team, department, company | The security lead, on hardware. Never an agent. |
| `author`       | personal                            | A human author, for their own skills.           |

Signatures cover `{domain, name, version, contentHash, signedAt, keyId}`; the domain tag keeps
a signature made for one purpose (a skill) from being replayed for another (a revocation list).

`verifySkill` checks, in order: revoked entry, downgrade below the minimum version the caller
passes (the registry passes the higher of the level's newest version and the name's floor),
missing signature, name, version and content hash match, key in the keyring, key not revoked,
role allowed for the level, then the signature itself. Any failure is a refusal.

A signed revocation list carries entries (name, version, optionally an exact content hash) and
`revokedKeys`. Its semantics:

- It must be signed by an `org-security` key in the keyring. A list may not revoke the key that
  signed it. To retire the org key, a second `org-security` key (the rotation key) signs the
  list that revokes the first.
- Everything signed by a revoked key is refused (`key-revoked`), whether or not any entry names
  the skill, and a signed level re-checks this on every `open`, not only at install.
- A successor list must have a sequence no lower than the current one, may not be signed by a
  key the current list revokes, and may not drop a key revocation. Revoked keys stay revoked.

## Loader, router and grants

`SkillLibrary.describeAll()` returns names and descriptions only. `load(name)` fetches a body
on demand, re-checks its content hash against what was listed and returns resources by path
(never `SKILL.md` or the signature). When a name exists at several levels the highest wins.

`route({ taskType, text })` picks skills: an exact `task-types` match first (score 1000), then
distinct-word overlap between the text and each skill's name (2 per word) and description (1
per word). Ties break by level, then name, so the answer does not depend on input order.

`grantLayer` turns each loaded skill's `requires` into the skill layer that is intersected with
the other layers (employee, team, ticket, department ceiling): one grant per requested tool,
the declared classes (`read` when none are declared) and, as a constraint, the declared hosts
(an empty list means no network). **If any loaded skill is quarantined, the whole layer is
empty**, so the run keeps no tools and no network. A quarantined body is also returned with
`untrusted: true`; the runtime must treat it like web content and taint the run. Nothing applies
this layer when tokens are issued yet (see the known gaps).

## Evaluation harness

`runSkillEval({ skill, cases, complete })` sends one request per case with the skill body as
the system prompt and grades the reply with data-defined checks: `contains`, `not-contains`,
`regex`, `json-schema`, `tool-called` (name plus a subset of arguments). The report has pass
rate, cost in integer USD micros (from an injected price function), token usage, every failed
check and the per-case output. `completeWith(modelPort)` adapts a `ModelPort` to the
completion function; tests pass a scripted function and need no network.

## What is real, what is simulated, known gaps

Real: everything above runs on the file system and `node:crypto` with real ed25519 keys.

Not real or not done:

- **Scanner coverage.** The rules and the 62-sample hostile corpus were written by the same
  people, so passing the corpus shows the rules do what was intended, not that unknown attacks
  are caught. It cannot see behaviour that only appears at run time. Quarantine, signing and
  the grant layer are the controls; the scanner is a filter in front of them.
- **Enforcement is downstream.** This package yields an empty grant layer and an `untrusted`
  flag for quarantined skills. vaultd and the runtime must apply them (invariants 5 and 7), and
  they do not yet: nothing in `runtime`, `org` or `cli` calls `grantLayer` or `grantLayerFor` or
  supplies org's `skillLayerFor` (only `evals`, `learning` and tests do), and no run loads a
  skill body or turns a skill's `requires` into grants (the CLI reads skill summaries only for
  the scraping preflight, which narrows and grants nothing). So today a quarantined skill gets
  no tools or network because nothing uses it, not because a grant layer is applied when
  tokens are issued.
- **Key custody.** There is no signing CLI or hardware-key integration here; the holder's tool
  builds the `SKILL.sig.json` and, for promotions, hands it to `promote(..., { signature })`.
- **Revocation distribution.** Callers fetch and pass a signed list to `setRevocations`;
  there is no network fetch, schedule or persistence of the list.
- **Registry concurrency.** One writer at a time; there is no lock file. Install is atomic
  against crashes and failed writes (staging directory plus rename, rollback of the version
  directory if the state record cannot be written) but not against two processes, which can
  also lose an update to the same name's floor file, or lower it by writing the older value last.
- **Downgrade floor: what is enforced.** A name's floor survives `remove`, `demote` and a new
  registry process, counts every level and every version ever installed (quarantined and
  since-revoked ones included), and refuses any install, promote or demote below it with
  `downgrade`. A damaged floor file refuses installs of that name instead of resetting.
  Tests: `test/floor.test.ts`.
- **Downgrade floor: what is not.** The file is plain JSON with no signature or MAC, because
  this package holds no key: someone who can write the registry directory can lower or delete
  it, as they can edit `state.json`, so it guards downgrades made through the registry, not
  local tampering. A quarantine import counts, so whoever may import there can raise a name's
  floor and block lower installs until a higher signed version ships (denial of service, not a
  bypass). The floor governs installs only: `remove` or `demote` of the active version still
  activates the newest older version left at that level, and `rollback` and `pin` pick any
  installed version; those passed the install checks and are re-verified on `open`. If the state
  write fails after the floor was raised, the floor stays raised and the same version installs
  again. A registry from before floors has none for a name until one of its versions is
  installed or removed.
- **Router.** Lexical, with no embeddings and no learning from outcomes.
- **Eval.** One turn per case; tools are offered but never executed. A `regex` check is capped
  at 512 characters but not in backtracking cost, so run untrusted case files with a timeout.
  Provider error text is copied (200 characters) into the report; providers must scrub secrets
  before they throw.
- **No audit trail.** The registry keeps the scan decision and signer per version in
  `state.json`; it does not write to the vault audit chain. The CLI should do that.

## Running the tests

```
npm run typecheck -- skills
npx vitest run packages/skills
npx eslint packages/skills && npx prettier --check packages/skills
```

Tests are deterministic and offline (temp directories, a fixed clock, scripted completions,
fresh ed25519 keys per run). Fixtures: `test/corpus.ts` (hostile samples with the rule id and
minimum severity each must trigger) and `test/benign.ts` (skills that must pass).

## Decisions

- **One key, one role.** A key id can be registered once, so a compromised author key cannot
  also be the org key. Keys are public-only inside the package.
- **Scan before signature.** A signed skill that scans as hostile is still refused at team
  level; a signature says who vouches for it, not that it is safe.
- **Quarantine is tolerant but powerless.** Hostile skills can be held and studied there; they
  get no signature check, no tools and no network.
- **Re-verify on open.** Content hash, revocation and, for signed levels, the signature are
  checked every time a skill is opened, so editing the files and `state.json` together, or
  revoking a key after install, takes effect at the next load. `inspect` leaves such skills out
  and says why instead of failing the rest.
- **Install what was verified.** The registry writes the bytes it already read, scanned and
  verified, never re-copying from the source directory, so a source that changes mid-install
  cannot slip content past the checks.
- **Names and versions are path parts, so they are validated.** Skill names, levels and the
  version keys in `state.json` are checked against the schema before they touch a path.
- **Levels change only by explicit operations.** `install` at a level, `promote` up, `demote`
  down; each re-checks the target level's scan policy, manifest strictness and signature, and
  the downgrade floor.
- **One floor per name, across levels, that only goes up.** A level's own history is deleted with
  its versions, so the floor is kept apart and counts every level. `rollback` is the explicit,
  human-approved way to run an older release that is still installed; content that was removed
  ships again only as a new, signed, higher version.
- **A quarantined skill empties the whole grant layer.** A quarantined body in context could
  steer tools granted for a trusted skill, so the layer fails closed for the run.
- **Money-like numbers are integers.** Eval cost is integer USD micros; a price function that
  returns anything else aborts the run.
