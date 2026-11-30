import { createHash } from "node:crypto";
import type { Taint } from "@hades/schemas";
import type { Doc, KnowledgeGraph } from "./graph";

/*
 * Adapts the knowledge graph to what the runtime's `memory.read` and `memory.write` tools expect
 * (`MemoryStore` in @hades/runtime, matched here by shape so this package does not import it).
 * Notes an employee writes are private to that employee. A record that came from content outside the
 * trust boundary is returned with its taint, which makes the reading run tainted.
 */

export interface RuntimeMemoryRecord {
  key: string;
  text: string;
  tags?: string[];
  updatedAt?: string;
  taint?: Taint;
}

export interface RuntimeMemory {
  read(
    q: { query?: string; key?: string; limit: number },
    who: { employeeId: string; runId: string },
  ): Promise<RuntimeMemoryRecord[]>;
  write(
    rec: { key?: string; text: string; tags?: string[] },
    who: { employeeId: string; runId: string },
  ): Promise<{ key: string }>;
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** A key the model chooses becomes a document id; anything that is not a plain id is hashed, so it can never name another kind of row. */
export const docIdForKey = (key: string): string =>
  SAFE_ID.test(key) && !key.startsWith("episode:")
    ? `note:${key}`
    : `note:k_${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;

export function toRuntimeMemory(
  graph: KnowledgeGraph,
  opts: { taintOfRun?: (runId: string) => Taint | undefined } = {},
): RuntimeMemory {
  const record = (d: Doc): RuntimeMemoryRecord => ({
    key: typeof d.meta["key"] === "string" ? d.meta["key"] : d.id,
    text: d.title ? `${d.title}\n${d.text}` : d.text,
    ...(d.tags.length ? { tags: d.tags } : {}),
    updatedAt: d.updatedAt,
    ...(d.taint.tainted ? { taint: d.taint } : {}),
  });
  return {
    async read(q, who) {
      if (q.key !== undefined) {
        const d =
          graph.getDoc(docIdForKey(q.key), who.employeeId) ?? graph.getDoc(q.key, who.employeeId);
        return d ? [record(d)] : [];
      }
      if (!q.query) return [];
      const hits = await graph.search(q.query, { viewer: who.employeeId, limit: q.limit });
      return hits.map((h) => record(h.doc));
    },
    async write(rec, who) {
      const key = rec.key ?? `${who.runId}-${Date.now().toString(36)}`;
      const taint = opts.taintOfRun?.(who.runId);
      const d = await graph.putDoc({
        id: docIdForKey(key),
        kind: "note",
        scope: "private",
        owner: who.employeeId,
        text: rec.text,
        tags: rec.tags ?? [],
        meta: { key, runId: who.runId },
        ...(taint?.tainted ? { taint } : {}),
      });
      return { key: typeof d.meta["key"] === "string" ? d.meta["key"] : d.id };
    },
  };
}
