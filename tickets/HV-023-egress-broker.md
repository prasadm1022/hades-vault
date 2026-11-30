---
id: HV-023
title: Egress broker
phase: P1
epic: vaultd
area: packages/vaultd
status: in-progress
priority: p0
depends_on:
  - HV-019
  - HV-015
gate: P1
reuse:
  - mode: adapt
    source: mcp-proxy-for-aws
---

## Goal

Outbound HTTP through vaultd: host allowlist, credential injection by handle at the last hop, tainted responses.

## Acceptance criteria

- [ ] Allowlist is re-checked on every redirect
- [ ] SSRF suite: loopback, private ranges, link-local metadata addresses, DNS rebinding (resolve once, connect to that IP)
- [ ] Secret values never appear in responses, errors or logs
- [ ] Size and time limits

## Notes

The runtime never sees a credential. It sends a handle and gets a response.

## Progress

- 2026-11-29 in-progress
