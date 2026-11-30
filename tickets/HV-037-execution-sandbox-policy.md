---
id: HV-037
title: Execution sandbox policy
phase: P1
epic: runtime
area: packages/runtime
status: done
priority: p1
depends_on:
  - HV-036
---

## Goal

Command execution runs in a container when one is available; otherwise every exec asks first.

## Acceptance criteria

- [x] Policy interface with a container adapter and an ask-first fallback
- [x] Without a sandbox exec is never silent
- [x] Network for sidecars only through the egress proxy

## Notes

- Tests: test/sandbox.test.ts (policy and its re-probe timer, docker argv, a fake docker CLI, exec.run never runs on the host without a receipt, mode changes between authorize and run).
- DockerSandbox has not been run against a real Docker daemon; its argv and CLI calls are tested with a fake command runner. Sandbox network can only be none or a named isolated docker network plus the egress proxy variables.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/runtime/test; see Notes
