---
id: HV-027
title: Provider interface and message conversions
phase: P1
epic: runtime
area: packages/runtime
status: in-progress
priority: p0
depends_on:
  - HV-003
gate: P1
reuse:
  - mode: adapt
    source: Switchyard
---

## Goal

A `Provider` interface and conversions between the message IR and the Anthropic and OpenAI wire formats.

## Acceptance criteria

- [ ] Tool-call round trips are lossless in both directions
- [ ] Stop reasons and usage map consistently
- [ ] Fixture tests built from recorded payloads

## Progress

- 2026-11-29 in-progress
