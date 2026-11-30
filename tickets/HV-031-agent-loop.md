---
id: HV-031
title: Agent loop
phase: P1
epic: runtime
area: packages/runtime
status: in-progress
priority: p0
depends_on:
  - HV-027
  - HV-030
  - HV-024
gate: P1
reuse:
  - mode: adapt
    source: opencode
---

## Goal

The tool loop: call the model, run tools through the gateway, feed results back, stop on completion, budget or abort. Implements `AgentRunnerPort`.

## Acceptance criteria

- [ ] Turn, tool-call and cost budgets are enforced
- [ ] Abort signal stops within one step
- [ ] A tool result marked untrusted taints the run
- [ ] A `needs-approval` outcome pauses the run and surfaces the card id
- [ ] Parallel tool calls supported

## Notes

Port the design, not the Effect/Bun coupling.

## Progress

- 2026-11-29 in-progress
