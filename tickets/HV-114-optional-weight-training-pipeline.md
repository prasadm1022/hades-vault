---
id: HV-114
title: Optional weight training pipeline
phase: P6
epic: learning
area: packages/learning
status: deferred
priority: p2
depends_on:
  - HV-076
---

## Goal

LoRA fine-tuning of small open-weight models on approved traces, off by default.

## Acceptance criteria

- [ ] Disabled unless explicitly enabled
- [ ] Uses only open-weight teacher output, company work and human labels

## Notes

Needs a GPU.
