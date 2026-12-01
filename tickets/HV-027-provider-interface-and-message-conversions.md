---
id: HV-027
title: Provider interface and message conversions
phase: P1
epic: runtime
area: packages/runtime
status: partial
priority: p0
depends_on:
  - HV-003
gate: P1
reuse:
  - mode: reference
    source: Switchyard
---

## Goal

A `Provider` interface and conversions between the message IR and the Anthropic and OpenAI wire formats.

## Acceptance criteria

- [x] Tool-call round trips are lossless in both directions
- [x] Stop reasons and usage map consistently
- [ ] Fixture tests built from recorded payloads

## Notes

- Tests: test/convert.test.ts (golden requests, lossless round trips in both directions, property tests, stop reason and usage tables across both wire formats).
- Not met: the third criterion asks for fixtures built from recorded payloads. The fixtures in test/fixtures are hand-written to the public API references (their `_provenance` field says so) because no key or network was available. Record real exchanges with RecordingProvider and replace them before relying on field-level fidelity.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 partial: conversions and fixture tests done; fixtures are hand-written, not recorded
