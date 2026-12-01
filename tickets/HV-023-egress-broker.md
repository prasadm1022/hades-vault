---
id: HV-023
title: Egress broker
phase: P1
epic: vaultd
area: packages/vaultd
status: done
priority: p0
depends_on:
  - HV-019
  - HV-015
gate: P1
reuse:
  - mode: reference
    source: mcp-proxy-for-aws
---

## Goal

Outbound HTTP through vaultd: host allowlist, credential injection by handle at the last hop, tainted responses.

## Acceptance criteria

- [x] Allowlist is re-checked on every redirect
- [x] SSRF suite: loopback, private ranges, link-local metadata addresses, DNS rebinding (resolve once, connect to that IP)
- [x] Secret values never appear in responses, errors or logs
- [x] Size and time limits

## Notes

The runtime never sees a credential. It sends a handle and gets a response.

Provenance: no code was copied or ported from mcp-proxy-for-aws; only the idea of injecting a credential at the last network hop was reused, so there is no `third_party/` entry. The broker is original.

Tested with a fake DNS resolver and fake transport (a changing answer per lookup for rebinding, redirects to private and unlisted hosts) and once against a real loopback HTTP server for size and time limits. The default transport pins the connection to the validated IP; that path is only exercised on loopback.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: egress broker: SSRF suite, redirects, limits, no secrets in output
