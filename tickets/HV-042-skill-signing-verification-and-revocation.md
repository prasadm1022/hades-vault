---
id: HV-042
title: Skill signing, verification and revocation
phase: P1
epic: skills
area: packages/skills
status: done
priority: p0
depends_on:
  - HV-040
---

## Goal

ed25519 signatures over a hash-pinned manifest, with a revocation list.

## Acceptance criteria

- [x] Tampering and downgrade are detected
- [x] Revoked skills are refused
- [x] Signing key roles are explicit: the org key is held by the security lead, never an agent

## Notes

- Tampering, downgrade, wrong key, wrong role for a level, domain separation, revoked entries, revoked keys and revocation-list rules: `packages/skills/test/signing.test.ts`; the same refusals through install and open: `packages/skills/test/registry.test.ts`.
- Roles are explicit (`org-security` may sign for personal and up, `author` for personal only). Key custody is organisational: a source test shows this package never generates, imports, exports or stores a private key, and the `Keyring` holds public keys only.
- Revocation semantics: a list may not revoke its own signer (a second org key retires the first), skills signed by a revoked key are refused whether or not a list entry names them, and a successor list may not be signed by a revoked key or drop a key revocation.
- Gaps: no signing CLI or hardware-key integration here, and fetching or persisting the revocation list is left to the caller.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: ed25519 signing, roles, revocation list with key-rotation semantics
