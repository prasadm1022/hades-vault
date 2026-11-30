---
id: HV-096
title: Connector SDK and conformance kit
phase: P4
epic: connectors
area: packages/connectors
status: done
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

- [x] Reference connector (HTTP JSON API) passes the suite
- [x] Idempotency keys are mandatory for writes
- [x] Connectors reach the network only through the egress port

## Notes

- Code: `packages/connectors/src` (SDK: `connector.ts`, `http.ts`, `retry.ts`, `rate-limit.ts`, `pagination.ts`, `tools.ts`; reference: `reference/http-json.ts`; kit: `testing/`). Tests: `packages/connectors/test` (185 tests across the package, 10 files' worth of cases: `reference.test.ts` runs every conformance case against the reference with nothing skipped).
- Reference passes the suite (core and HTTP groups). The suite is proved to have teeth: `mutants.test.ts` runs twelve broken variants and requires the right case to fail for each.
- Idempotency: refused at `BaseConnector` (before input validation, nothing happens) and again in `EgressHttp` for any method but GET and HEAD; conformance checks a write repeated with one key takes effect once and that a retried write reuses its key.
- Network: `http.ts` is the only file that builds an egress request; `boundary.test.ts` scans production source for network modules, HTTP libraries, `fetch`, `require` and dynamic imports; the conformance tripwire blocks global `fetch` and `net.Socket.connect` while a call runs.
- Not done: no real vendor connector, and nothing registers connector tools in vaultd's catalog or runs connector code behind the gateway (data for it is in `connectorCatalogEntries` and `connectorToolSpecs`). The mock sandbox encodes this repo's reading of Idempotency-Key and Retry-After; no real service was checked. See the package README for the full list of gaps.

## Progress

- 2026-11-30 in-progress
- 2026-11-30 done: connector SDK, conformance kit with 12 mutants, reference connector passes; 185 tests
