---
id: HV-016
title: Secret scrubber
phase: P1
epic: vault
area: packages/vault
status: todo
priority: p0
depends_on:
  - HV-015
gate: P1
reuse:
  - mode: copy
    source: gitleaks
  - mode: reimplement
    source: gitleaks
---

## Goal

Redact secrets from traces, logs and tool output using detection rules plus exact-match redaction of every value the vault holds.

## Acceptance criteria

- [ ] At least 30 detection rule fixtures (cloud keys, tokens, private keys, JWTs, connection strings)
- [ ] Vault-held secrets are caught in plain, base64, URL-encoded and split-by-whitespace forms
- [ ] Redaction is idempotent and keeps the text readable
- [ ] Linear-time on large input

## Notes

If the gitleaks rules cannot be fetched, write the rules from scratch and record that in THIRD_PARTY_NOTICES.md.
