---
id: HV-070
title: Trace recorder
phase: P3
epic: learning
area: packages/learning
status: done
priority: p0
depends_on:
  - HV-039
  - HV-016
  - HV-005
gate: P3
---

## Goal

Turn run events into scrubbed traces (schema v1) and store them encrypted, honouring the provider-terms gate.

## Acceptance criteria

- [x] Traces are scrubbed before storage; a planted secret never reaches disk
- [x] `trainingAllowed` follows the terms gate and taint
- [x] Retention policy configurable

## Progress

- 2026-11-30 in-progress

## Notes

- Code: `packages/learning/src/recorder.ts`, `archive.ts`, `store.ts`, `records.ts`; tests: `test/recorder.test.ts` (21), `test/store.contract.test.ts` (24, one suite run against the in-memory and the `node:sqlite` store).
- The recorder is a `RunEventSink`. It scrubs every string with the vault's scrubber (injected), checks that scrubbing the finished document changes nothing, and seals the body with a `TraceCipher`. `AesGcmCipher` is a real AES-256-GCM implementation bound to the row; the CLI should adapt the vault `FieldCipher` (domain `memory`) to the same port so the key stays in vaultd.
- When the terms gate blocks any model that served a run, the stored body has no steps (only outcome, cost, executor); a tainted run keeps its steps but is never `trainingAllowed`.
- Metadata (task type, employee, outcome, cost, timestamps) is stored in the clear so it can be queried; only the body is sealed. Lessons and other records are plaintext scrubbed text.
- Not done: no trace compaction or export; `store.list` filters by equality only (no pagination).
- 2026-11-30 done: recorder, sealed archive, retention, store contract suite
