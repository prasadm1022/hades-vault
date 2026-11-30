import type { ClockPort, IdPort } from "@hades/schemas";
import { HashingEmbedder, type EmbeddingProvider } from "../src/embedding";
import { KnowledgeGraph, type Scrub } from "../src/graph";
import { MemoryDb } from "../src/store";

export const T0 = "2026-12-01T00:00:00.000Z";

export interface FakeClock extends ClockPort {
  advance(ms: number): void;
}

export function fakeClock(start = T0): FakeClock {
  let t = Date.parse(start);
  return {
    now: () => new Date(t),
    advance: (ms) => {
      t += ms;
    },
  };
}

/** Sequential ids: `doc_000001`, `wm_000002`, ... */
export function fakeIds(): IdPort {
  let n = 0;
  return { next: (prefix) => `${prefix}_${String(++n).padStart(6, "0")}` };
}

/** Built from parts so no complete token-shaped literal sits in the source. */
export const PLANTED_SECRET = ["sk", "live", "Qw3rTy8UiOp2AsDf5GhJk9Lz"].join("_");

export const scrub: Scrub = (text) => text.split(PLANTED_SECRET).join("[REDACTED]");

export function rig(over: { path?: string; embedder?: EmbeddingProvider | null } = {}) {
  const clock = fakeClock();
  const db = new MemoryDb(over.path ?? ":memory:");
  const embedder = over.embedder === null ? undefined : (over.embedder ?? new HashingEmbedder(128));
  const graph = new KnowledgeGraph({
    db,
    clock,
    ids: fakeIds(),
    scrub,
    ...(embedder ? { embedder } : {}),
  });
  return { clock, db, graph, embedder };
}
