# @hades/memory

What an employee remembers and what the company knows: a working memory that stays inside a token budget, an episodic record of every run, and a shared knowledge graph on SQLite with full-text and vector search.

Status: first public release (v3.0.0), no external security review. Do not describe this package as production-ready.

## What works

| Part                | What it does                                                                                                                                                                                                                |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WorkingMemory`     | Per-run items inside a token budget. Past the budget the oldest unpinned items fold into a summary; the originals go to an `archive` callback and can be read back with `expand`.                                           |
| `EpisodicMemory`    | One record per run, private to the employee (or shared), found by text or vector. `EpisodeRecorder` is a runtime `RunEventSink` that writes an episode for every run that ends.                                             |
| `KnowledgeGraph`    | Documents (facts, episodes, notes), entities and relations over one SQLite file. `searchText` (FTS5, BM25, or a weighted scan on a build without FTS5), `searchVector` (cosine), `search` (both, fused by reciprocal rank). |
| `EmbeddingProvider` | The interface a real embedding model plugs into. `HashingEmbedder` is the deterministic default; `bruteForceTopK` is the fallback search over stored vectors.                                                               |
| `toRuntimeMemory`   | Adapts the graph to the runtime's `memory.read` and `memory.write` tools (matched by shape; checked against `MemoryStore` from `@hades/runtime` at compile time).                                                           |

Entities and relations are queryable: `findEntities` (by name, alias or kind), `relations` (any of from, to and type), `neighbors` (direction, type, depth up to 3) and `factsAbout`.

## Using it

```ts
const db = new MemoryDb("memory.db"); // ":memory:" for tests
const graph = new KnowledgeGraph({ db, clock, ids, scrub, embedder: new HashingEmbedder(256) });

const acme = graph.upsertEntity({ kind: "company", name: "Acme", aliases: ["Acme Corp"] });
await graph.addFact({ text: "Acme renewed in November.", entities: [acme.id] });
const hits = await graph.search("acme renewal", { viewer: "emp_1" });
const taint = taintOfHits(hits); // the reader inherits the taint of what it read
```

`scrub` is the vault's scrubber, passed in. Nothing here holds a secret.

## Real, simulated, and known gaps

Real: SQLite (`node:sqlite`) with WAL, an FTS5 index where the build has the module (porter stemming, BM25 with the title weighted most) and a weighted scan where it does not, idempotent migrations, transactions, private and shared scope, taint that only grows, scrubbing of every string that is stored.

Simulated or limited:

- **Embeddings.** `HashingEmbedder` has no model behind it. It finds text that shares words and word parts (so a typo or a different ending still matches), not text that merely means the same thing. A real model goes behind `EmbeddingProvider`; nothing here calls one.
- **Vector search is linear.** It compares the query with every stored vector of visible documents. Fine for one company's memory; an indexed store (an extension, or a separate service) can replace `bruteForceTopK`.
- **One embedding space at a time.** A document has one vector. Changing the embedder means `reindex()`; until then the old vectors are ignored.
- **FTS5 is used when the SQLite build has it.** Node 22's bundled SQLite has no FTS module at all, so on those builds the index is not created, the triggers are removed (they would fail every write) and `searchText` scans the same three columns with a rough suffix strip, weighted title 5, tags 2, text 1. `MemoryDb#fts5` says which path is in use. A later build with FTS5 recreates the triggers and rebuilds the index.
- **Not encrypted at rest.** Text is stored in the clear so it can be indexed (ADR 0004, threat T22). Keep the vault folder on an encrypted volume. Titles, names, tags and relation types are visible to anyone who can read the file.
- **Scrubbing is only as good as the scrubber.** A secret with no known shape that the vault's scrubber does not know will be stored.
- **No access control beyond scope.** A private row is visible to its owner only and a shared row to everyone in the process; there is no per-department or per-role visibility, and `viewer` is trusted from the caller.
- **No forgetting.** Nothing expires or compacts old episodes yet.
- **Entity resolution is by normalised name.** Two spellings are one entity only if they are listed as aliases; there is no fuzzy merge.

## Decisions

- **Taint is a property of the row and only grows.** Rewriting a tainted fact from a clean source does not clear it; only deleting it does. Every read returns the taint so the runtime can taint the reading run (security invariant 5).
- **Private by default for what a run writes.** `memory.write` notes and episodes belong to one employee; another employee cannot read or overwrite them. A key the model picks is hashed into a document id when it is not a plain id, so it cannot name an episode or another kind of row.
- **FTS5 queries are built, not passed through.** Every word is quoted and the words are OR-ed, so no query can use operators, column filters or wildcards.
- **Hybrid search uses reciprocal rank fusion.** BM25 and cosine scores are on different scales; ranks are not.
- **Summaries are shorter than what they replace.** Folding that does not save tokens is not done, and pinned items and the most recent items are folded last.

## Running the tests

```
npm run typecheck -- memory
npx vitest run packages/memory
npx eslint packages/memory && npx prettier --check packages/memory
```

Tests are deterministic and offline: in-memory databases (temp directories for the file tests), a fake clock, sequential ids, the hashing embedder. A planted secret is built from parts at run time and checked against the raw database file.
