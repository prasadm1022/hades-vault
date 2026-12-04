---
id: HV-078
title: Memory and knowledge graph
phase: P3
epic: memory
area: packages/memory
status: done
priority: p1
depends_on:
  - HV-014
reuse:
  - mode: reference
    source: billion-context
  - mode: reference
    source: mcp-servers
---

## Goal

Working memory with compression, episodic memory of every run, a shared knowledge graph on SQLite FTS5, and a pluggable embedding interface with a brute-force cosine fallback.

## Acceptance criteria

- [x] Search by full text and by vector
- [x] Entities and relations queryable
- [x] Embedding provider is an interface; a deterministic hashing embedder is the test default

## Progress

- 2026-11-30 in-progress

## Notes

- Code: `packages/memory/src` (embedding, store, graph, working, episodic, runtime); tests: `packages/memory/test` (50, in 5 files).
- Search: full text through SQLite FTS5 (porter stemming, BM25, queries built from quoted words so operators do nothing) and by vector through the `EmbeddingProvider` interface with a brute-force cosine search; `search` fuses both by reciprocal rank. The deterministic `HashingEmbedder` is the default in every test and has pinned output.
- Entities and relations are queryable by name, alias, kind, pattern and neighbourhood. Working memory folds old unpinned items into a summary inside a token budget and keeps the originals retrievable; episodic memory writes one private record per run through a `RunEventSink`.
- Not done: the hashing embedder is lexical, not semantic; vector search is linear; text is not encrypted at rest (ADR 0004); no forgetting or expiry. The README lists these.
- 2026-11-30 done: memory: working, episodic, FTS5 graph, embedding interface, 50 tests
- 2026-12-04 fixed: FTS5 is a compile-time module and Node 22's bundled SQLite has none, so creating the index made every store fail to open. The index and its triggers are now created only when the module is present; without it the triggers are removed and text search scans the same columns with a rough suffix strip. A later build with FTS5 recreates them and rebuilds the index. 50 tests pass on both kinds of build.
