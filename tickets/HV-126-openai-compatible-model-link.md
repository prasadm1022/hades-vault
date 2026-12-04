---
id: HV-126
title: OpenAI-compatible model link for a self-hosted model
phase: P7
epic: runtime
area: packages/cli
status: todo
priority: p1
depends_on:
  - HV-023
  - HV-029
---

## Goal

A person who runs their own model (Mistral, vLLM, llama.cpp or any OpenAI-compatible endpoint) can
point the company at it, and `run` calls it through the vault: the key (or nothing, for a local
endpoint) is a handle, vaultd injects it at the last network hop, and the host is granted narrowly.
Today the config accepts only `provider: "anthropic"` and there is no way to store a model key, so a
self-hosted model cannot be the company's brain.

## Acceptance criteria

- [ ] `config.model` becomes a discriminated union of `anthropic` and `openai-compatible` (with
      `baseUrl`), validated with zod; the default is unchanged
- [ ] `hades model show` and `hades model set` write the config (`--provider`, `--base-url`,
      `--model`, `--secret <handle>`); no secret is ever read from argv
- [ ] A secret can be stored in the vault by handle, through a vaultd route, audited, and the
      daemon's scrubber learns the value (a second process writing the vault does not)
- [ ] A run's token carries model egress for that host only, through the egress broker; a base URL
      with no grant is denied, not attempted
- [ ] `defaultProvider` builds `OpenAICompatibleProvider` from the config; the pricing table has a
      row for the model or the run records metadata only (the terms gate sees the provider)
- [ ] Tests: the config round trip, the factory choice, a denied host, the audit entry, a scripted
      end-to-end run through a fake OpenAI-compatible server
- [ ] `docs/simulated-vs-real.md`, the CLI reference and the quickstart stop saying "no model key
      command"; the risk of a key in a local endpoint's env is stated

## Notes

- Today: `config.ts` pins `provider` with `z.literal("anthropic")`; `work.ts`'s `defaultProvider`
  builds only `AnthropicProvider`; `RUNTIME_ROUTES` and `CONSOLE_ROUTES` have no route that stores a
  secret; `docs/simulated-vs-real.md` says "No model key command", and a real model call would be
  denied until model calls get their own grant.
- The provider itself exists and is tested (`OpenAICompatibleProvider`, HV-029). This ticket is the
  link, the grant and the key path around it, not another wire format.
- Storing a secret needs care: the scrubber learns values from vaultd, so a route is the honest
  place, and the egress broker's host binding is what keeps a handle from being sent elsewhere.
