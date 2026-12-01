---
id: HV-031
title: Agent loop
phase: P1
epic: runtime
area: packages/runtime
status: done
priority: p0
depends_on:
  - HV-027
  - HV-030
  - HV-024
gate: P1
reuse:
  - mode: reference
    source: opencode
---

## Goal

The tool loop: call the model, run tools through the gateway, feed results back, stop on completion, budget or abort. Implements `AgentRunnerPort`.

## Acceptance criteria

- [x] Turn, tool-call and cost budgets are enforced
- [x] Abort signal stops within one step
- [x] A tool result marked untrusted taints the run
- [x] A `needs-approval` outcome pauses the run and surfaces the card id
- [x] Parallel tool calls supported

## Notes

Port the design, not the Effect/Bun coupling.

- Tests: test/agent.test.ts (turn, tool-call and cost budgets; abort before, during a model call, during a tool and during an approval wait; untrusted taint and envelope; needs-approval stop and wait-then-retry; parallel calls) and test/events.test.ts.
- Gate suites run on scripted providers, so they test the loop's machinery, not model quality.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/runtime/test; see Notes
