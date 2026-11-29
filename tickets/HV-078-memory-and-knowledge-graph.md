---
id: HV-078
title: Memory and knowledge graph
phase: P3
epic: memory
area: packages/memory
status: todo
priority: p1
depends_on:
  - HV-014
reuse:
  - mode: adapt
    source: billion-context
  - mode: adapt
    source: mcp-servers
---

## Goal

Working memory with compression, episodic memory of every run, a shared knowledge graph on SQLite FTS5, and a pluggable embedding interface with a brute-force cosine fallback.

## Acceptance criteria

- [ ] Search by full text and by vector
- [ ] Entities and relations queryable
- [ ] Embedding provider is an interface; a deterministic hashing embedder is the test default
