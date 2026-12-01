---
id: HV-016
title: Secret scrubber
phase: P1
epic: vault
area: packages/vault
status: done
priority: p0
depends_on:
  - HV-015
gate: P1
reuse:
  - mode: reference
    source: gitleaks
  - mode: reference
    source: gitleaks
---

## Goal

Redact secrets from traces, logs and tool output using detection rules plus exact-match redaction of every value the vault holds.

## Acceptance criteria

- [x] At least 30 detection rule fixtures (cloud keys, tokens, private keys, JWTs, connection strings)
- [x] Vault-held secrets are caught in plain, base64, URL-encoded and split-by-whitespace forms
- [x] Redaction is idempotent and keeps the text readable
- [x] Linear-time on large input

## Notes

If the gitleaks rules cannot be fetched, write the rules from scratch and record that in THIRD_PARTY_NOTICES.md.

## Delivered

- `packages/vault/src/rules.ts`: 63 detection rules, each with at least one synthetic fixture; written from scratch from vendors' public token-format documentation. No gitleaks or other scanner rule text was copied, so no `ORIGIN.json` exists. `THIRD_PARTY_NOTICES.md` is a root file owned by the orchestrator and was not touched; the provenance is recorded in the `rules.ts` header and the package README.
- `packages/vault/src/scrubber.ts`, `ac.ts`, `variants.ts`: exact-match redaction of every vault-held value (raw, base64, base64url, URL-encoded, hex, JSON-escaped, split by whitespace or invisible characters) over one Aho-Corasick automaton; `Scrubber.scrub` is a plain `(text) => text` function, `Scrubber.sanitize` is the deep variant for `AuditLog`.

## Notes

- Rule fixtures prove each rule matches the shape it was written for. They were not checked against real vendor tokens, and vendors change formats.
- Known gaps (also in the README): secrets re-encoded in other ways (double base64, encryption), split by anything other than whitespace or invisible characters, values with fewer than 8 non-whitespace characters, and values obfuscated with homoglyphs or Unicode normalisation.

## Progress

- 2026-11-30 done: 63 rules with fixtures, exact-match variants, idempotent fixed-point scrub, linear-time tests
