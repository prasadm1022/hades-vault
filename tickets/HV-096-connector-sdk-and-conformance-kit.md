---
id: HV-096
title: Connector SDK and conformance kit
phase: P4
epic: connectors
area: packages/connectors
status: todo
priority: p0
depends_on:
  - HV-023
  - HV-003
gate: P4
reuse:
  - mode: adapt
    source: craft-libs
---

## Goal

A connector interface (auth by handle, rate limits, retries, idempotency keys, pagination) and a conformance suite every connector must pass, with a mock sandbox server helper.

## Acceptance criteria

- [ ] Reference connector (HTTP JSON API) passes the suite
- [ ] Idempotency keys are mandatory for writes
- [ ] Connectors reach the network only through the egress port
