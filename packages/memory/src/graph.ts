import { createHash } from "node:crypto";
import { CLEAN_TAINT, mergeTaint, type ClockPort, type IdPort, type Taint } from "@hades/schemas";
import { z } from "zod";
import { bruteForceTopK, tokenize, type EmbeddingProvider } from "./embedding";
import { fail } from "./errors";
import {
  MemoryDb,
  type DocKind,
  type DocRow,
  type EntityRow,
  type RelationRow,
  type Scope,
} from "./store";

/** Redacts secrets from text. The vault's scrubber is passed in; this package never sees a secret value. */
export type Scrub = (text: string) => string;

/*
 * The shared knowledge graph and the document store under it.
 *
 * - Documents (facts, episodes, notes) are found by full text (SQLite FTS5, BM25, or a weighted
 *   scan when the SQLite build has no FTS5) and by vector (an `EmbeddingProvider`; brute-force
 *   cosine over the stored vectors). `search` fuses both.
 * - Entities and relations are queryable: look an entity up by name or alias, list its relations,
 *   walk its neighbours, read the facts that mention it.
 * - Everything is scrubbed on the way in. Anything derived from content outside the trust boundary
 *   carries a taint flag that only grows, and every read says so, so the caller can taint its run.
 * - A private row is visible to its owner only; shared rows are visible to everyone.
 */

const MAX_TEXT = 20_000;
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const normName = (s: string): string =>
  s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

const TaintInput = z.object({
  tainted: z.boolean(),
  sources: z.array(z.string().max(300)).max(50).default([]),
});
const Tags = z.array(z.string().min(1).max(60)).max(20).default([]);

const NewDoc = z.object({
  id: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)
    .optional(),
  kind: z.enum(["episode", "fact", "note"]),
  scope: z.enum(["shared", "private"]).default("shared"),
  owner: z.string().min(1).max(128).optional(),
  title: z.string().max(200).default(""),
  text: z.string().min(1).max(MAX_TEXT),
  tags: Tags,
  meta: z.record(z.string(), z.unknown()).default({}),
  taint: TaintInput.optional(),
  entityIds: z.array(z.string()).max(50).default([]),
});
export type NewDocInput = z.input<typeof NewDoc>;

const NewEntity = z.object({
  kind: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/),
  name: z.string().min(1).max(200),
  aliases: z.array(z.string().min(1).max(200)).max(20).default([]),
  props: z.record(z.string(), z.unknown()).default({}),
  scope: z.enum(["shared", "private"]).default("shared"),
  owner: z.string().min(1).max(128).optional(),
  taint: TaintInput.optional(),
});
export type NewEntityInput = z.input<typeof NewEntity>;

const RelationType = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/);

export interface Doc {
  id: string;
  kind: DocKind;
  scope: Scope;
  owner?: string;
  title: string;
  text: string;
  tags: string[];
  meta: Record<string, unknown>;
  taint: Taint;
  createdAt: string;
  updatedAt: string;
}

export interface Entity {
  id: string;
  kind: string;
  name: string;
  aliases: string[];
  props: Record<string, unknown>;
  scope: Scope;
  owner?: string;
  taint: Taint;
}

export interface Relation {
  id: string;
  from: string;
  to: string;
  type: string;
  weight: number;
  sourceDoc?: string;
  taint: Taint;
}

export interface Hit {
  doc: Doc;
  score: number;
  /** Which search found it. */
  via: "text" | "vector" | "both";
}

export interface Neighbor {
  entity: Entity;
  relation: Relation;
  /** Steps from the starting entity. */
  depth: number;
  /** `out`: the relation points away from the previous entity; `in`: toward it. */
  direction: "out" | "in";
}

export interface SearchOptions {
  /** Whose view: shared rows plus this employee's private rows. */
  viewer?: string;
  kinds?: readonly DocKind[];
  limit?: number;
}

export interface GraphDeps {
  db: MemoryDb;
  clock: ClockPort;
  ids: IdPort;
  scrub: Scrub;
  /** Optional: without one only full-text search works. */
  embedder?: EmbeddingProvider;
}

const taintOf = (tainted: boolean, sources: string[]): Taint => ({ tainted, sources });

const toDoc = (r: DocRow): Doc => ({
  id: r.id,
  kind: r.kind,
  scope: r.scope,
  ...(r.owner ? { owner: r.owner } : {}),
  title: r.title,
  text: r.text,
  tags: r.tags,
  meta: r.meta,
  taint: taintOf(r.tainted, r.taintSources),
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

const toEntity = (r: EntityRow): Entity => ({
  id: r.id,
  kind: r.kind,
  name: r.name,
  aliases: r.aliases,
  props: r.props,
  scope: r.scope,
  ...(r.owner ? { owner: r.owner } : {}),
  taint: taintOf(r.tainted, r.taintSources),
});

const toRelation = (r: RelationRow): Relation => ({
  id: r.id,
  from: r.src,
  to: r.dst,
  type: r.type,
  weight: r.weight,
  ...(r.sourceDoc ? { sourceDoc: r.sourceDoc } : {}),
  taint: taintOf(r.tainted, r.taintSources),
});

const MAX_QUERY_WORDS = 12;

/**
 * The escaped FTS5 expression for free text, for callers that build their own index: every word is
 * quoted and the words are OR-ed, so no query can use FTS5 operators, column filters or `*`.
 * Undefined when there is nothing to search for.
 */
export function ftsQuery(text: string): string | undefined {
  const words = tokenize(text).slice(0, MAX_QUERY_WORDS);
  return words.length ? words.map((w) => `"${w}"`).join(" OR ") : undefined;
}

/** The taint a reader inherits from what it read. */
export const taintOfHits = (hits: readonly { doc: Doc }[]): Taint =>
  hits.reduce((t, h) => mergeTaint(t, h.doc.taint), CLEAN_TAINT);

const RRF_K = 60;

export class KnowledgeGraph {
  constructor(private readonly d: GraphDeps) {}

  // ---- documents -----------------------------------------------------------------------------

  /** Store a document (new, or an update by id from the same owner), scrubbed, indexed and linked to entities. */
  async putDoc(input: NewDocInput): Promise<Doc> {
    const p = NewDoc.parse(input);
    if (p.scope === "private" && !p.owner)
      fail("invalid-input", "a private document needs an owner");
    const id = p.id ?? this.d.ids.next("doc");
    const existing = this.d.db.getDoc(id);
    if (existing && existing.owner !== (p.owner ?? null))
      fail("forbidden", `document ${id} belongs to someone else`);
    const s = this.d.scrub;
    const text = s(p.text);
    const title = s(p.title);
    const tags = p.tags.map(s);
    const meta = JSON.parse(s(JSON.stringify(p.meta))) as Record<string, unknown>;
    const now = this.d.clock.now().toISOString();
    // The vector is made before the write so a failing embedder leaves nothing half stored.
    const vec = this.d.embedder
      ? (await this.d.embedder.embed([`${title}\n${text}`]))[0]
      : undefined;
    return this.d.db.transaction(() => {
      const row = this.d.db.upsertDoc({
        id,
        kind: p.kind,
        scope: p.scope,
        owner: p.owner ?? null,
        title,
        text,
        tags,
        meta,
        tainted: p.taint?.tainted ?? false,
        taintSources: (p.taint?.sources ?? []).map(s),
        createdAt: now,
        updatedAt: now,
      });
      if (vec && this.d.embedder) this.d.db.setVector(id, this.d.embedder.id, vec);
      if (p.entityIds.length) this.d.db.linkDoc(id, p.entityIds);
      return toDoc(row);
    });
  }

  getDoc(id: string, viewer?: string): Doc | undefined {
    const r = this.d.db.getDoc(id);
    return r && this.canSee(r.scope, r.owner, viewer) ? toDoc(r) : undefined;
  }

  /** Only the owner can delete a document. */
  deleteDoc(id: string, by: string): boolean {
    const r = this.d.db.getDoc(id);
    if (!r) return false;
    if (r.owner !== by) fail("forbidden", `document ${id} belongs to someone else`);
    return this.d.db.deleteDoc(id);
  }

  // ---- search --------------------------------------------------------------------------------

  /** Full text, BM25-ranked over the FTS5 index (a weighted scan when the SQLite build has no FTS5). */
  searchText(query: string, o: SearchOptions = {}): Hit[] {
    const terms = tokenize(query).slice(0, MAX_QUERY_WORDS);
    if (!terms.length) return [];
    return this.hydrate(this.d.db.fts(terms, o.viewer, o.kinds, o.limit ?? 10), "text");
  }

  /** By vector, brute-force cosine over the stored vectors. Needs an embedder; documents are skipped until they have a vector. */
  async searchVector(query: string, o: SearchOptions = {}): Promise<Hit[]> {
    const e = this.d.embedder;
    if (!e || !query.trim()) return [];
    const [q] = await e.embed([query]);
    if (!q) return [];
    const top = bruteForceTopK(q, this.d.db.vectors(e.id, o.viewer, o.kinds), o.limit ?? 10).filter(
      (s) => s.score > 0,
    );
    return this.hydrate(top, "vector");
  }

  /** Both searches, fused by reciprocal rank so neither scale dominates. */
  async search(query: string, o: SearchOptions = {}): Promise<Hit[]> {
    const limit = o.limit ?? 10;
    const wide = { ...o, limit: Math.max(limit * 3, 20) };
    const [text, vector] = [this.searchText(query, wide), await this.searchVector(query, wide)];
    const fused = new Map<string, { hit: Hit; score: number; text: boolean; vector: boolean }>();
    const add = (hits: Hit[], from: "text" | "vector"): void => {
      hits.forEach((h, rank) => {
        const cur = fused.get(h.doc.id) ?? { hit: h, score: 0, text: false, vector: false };
        cur.score += 1 / (RRF_K + rank + 1);
        cur[from] = true;
        fused.set(h.doc.id, cur);
      });
    };
    add(text, "text");
    add(vector, "vector");
    return [...fused.values()]
      .sort((a, b) => b.score - a.score || (a.hit.doc.id < b.hit.doc.id ? -1 : 1))
      .slice(0, limit)
      .map((f) => ({
        doc: f.hit.doc,
        score: f.score,
        via: f.text && f.vector ? "both" : f.text ? "text" : "vector",
      }));
  }

  /** Make a vector for every document that has none from the current embedder (after a change of embedder). */
  async reindex(batch = 100): Promise<number> {
    const e = this.d.embedder;
    if (!e) return 0;
    let n = 0;
    for (;;) {
      const rows = this.d.db.docsNeedingVectors(e.id, batch);
      if (rows.length === 0) return n;
      const vecs = await e.embed(rows.map((r) => `${r.title}\n${r.text}`));
      this.d.db.transaction(() =>
        rows.forEach((r, i) => this.d.db.setVector(r.id, e.id, vecs[i] as Float32Array)),
      );
      n += rows.length;
    }
  }

  // ---- entities and relations ----------------------------------------------------------------

  /** Create an entity, or update the one with the same kind and name: properties merge and aliases add up. */
  upsertEntity(input: NewEntityInput): Entity {
    const p = NewEntity.parse(input);
    if (p.scope === "private" && !p.owner) fail("invalid-input", "a private entity needs an owner");
    const s = this.d.scrub;
    const name = s(p.name).trim();
    const norm = normName(name);
    if (!norm) fail("invalid-input", "an entity needs a name");
    const id = `ent_${sha(`${p.kind}|${norm}`).slice(0, 20)}`;
    const old = this.d.db.getEntity(id);
    if (old && old.owner !== (p.owner ?? null))
      fail("forbidden", `entity ${id} belongs to someone else`);
    const now = this.d.clock.now().toISOString();
    const props = JSON.parse(s(JSON.stringify(p.props))) as Record<string, unknown>;
    return toEntity(
      this.d.db.upsertEntity({
        id,
        kind: p.kind,
        name,
        norm,
        aliases: [...new Set(p.aliases.map((a) => normName(s(a))).filter((a) => a && a !== norm))],
        props,
        scope: p.scope,
        owner: p.owner ?? null,
        tainted: p.taint?.tainted ?? false,
        taintSources: (p.taint?.sources ?? []).map(s),
        createdAt: now,
        updatedAt: now,
      }),
    );
  }

  getEntity(id: string, viewer?: string): Entity | undefined {
    const r = this.d.db.getEntity(id);
    return r && this.canSee(r.scope, r.owner, viewer) ? toEntity(r) : undefined;
  }

  /** Look entities up by name or alias (substring, case-insensitive), optionally of one kind. Exact matches first. */
  findEntities(
    o: { query?: string; kind?: string; viewer?: string; limit?: number } = {},
  ): Entity[] {
    const norm = o.query ? normName(o.query) : undefined;
    return this.d.db
      .findEntities({
        ...(norm ? { norm } : {}),
        ...(o.kind ? { kind: o.kind } : {}),
        ...(o.viewer ? { viewer: o.viewer } : {}),
        limit: o.limit ?? 20,
      })
      .map(toEntity);
  }

  /** Say that two entities are related. Saying it again adds to the weight. */
  relate(input: {
    from: string;
    to: string;
    type: string;
    weight?: number;
    sourceDoc?: string;
    taint?: Taint;
  }): Relation {
    const type = RelationType.parse(input.type);
    const weight = z.int().min(1).max(1000).default(1).parse(input.weight);
    for (const id of [input.from, input.to])
      if (!this.d.db.getEntity(id)) fail("not-found", `entity ${id} does not exist`);
    const now = this.d.clock.now().toISOString();
    const t = input.taint ? TaintInput.parse(input.taint) : undefined;
    return toRelation(
      this.d.db.upsertRelation({
        id: `rel_${sha(`${input.from}|${type}|${input.to}`).slice(0, 20)}`,
        src: input.from,
        dst: input.to,
        type,
        weight,
        sourceDoc: input.sourceDoc ?? null,
        tainted: t?.tainted ?? false,
        taintSources: (t?.sources ?? []).map(this.d.scrub),
        createdAt: now,
        updatedAt: now,
      }),
    );
  }

  /** Relations matching a pattern: any of from, to and type may be left open. Both ends must be visible to the viewer. */
  relations(
    o: { from?: string; to?: string; type?: string; viewer?: string; limit?: number } = {},
  ): (Relation & { fromName: string; toName: string })[] {
    const rows = this.d.db.relations({
      ...(o.from ? { src: o.from } : {}),
      ...(o.to ? { dst: o.to } : {}),
      ...(o.type ? { type: o.type } : {}),
      limit: o.limit ?? 100,
    });
    const out: (Relation & { fromName: string; toName: string })[] = [];
    for (const r of rows) {
      const a = this.getEntity(r.src, o.viewer);
      const b = this.getEntity(r.dst, o.viewer);
      if (a && b) out.push({ ...toRelation(r), fromName: a.name, toName: b.name });
    }
    return out;
  }

  /** Entities reachable in up to `depth` steps (at most 3), nearest first, each once. */
  neighbors(
    entityId: string,
    o: {
      direction?: "out" | "in" | "both";
      type?: string;
      depth?: number;
      viewer?: string;
      limit?: number;
    } = {},
  ): Neighbor[] {
    const depth = Math.min(Math.max(o.depth ?? 1, 1), 3);
    const dir = o.direction ?? "both";
    const limit = o.limit ?? 100;
    if (!this.getEntity(entityId, o.viewer)) return [];
    const seen = new Set([entityId]);
    const out: Neighbor[] = [];
    let frontier = [entityId];
    for (let d = 1; d <= depth && frontier.length && out.length < limit; d++) {
      const next: string[] = [];
      for (const id of frontier) {
        const edges: { r: RelationRow; direction: "out" | "in" }[] = [];
        if (dir !== "in")
          edges.push(
            ...this.d.db
              .relations({ src: id, ...(o.type ? { type: o.type } : {}), limit })
              .map((r) => ({ r, direction: "out" as const })),
          );
        if (dir !== "out")
          edges.push(
            ...this.d.db
              .relations({ dst: id, ...(o.type ? { type: o.type } : {}), limit })
              .map((r) => ({ r, direction: "in" as const })),
          );
        for (const { r, direction } of edges) {
          const other = direction === "out" ? r.dst : r.src;
          if (seen.has(other)) continue;
          const e = this.getEntity(other, o.viewer);
          if (!e) continue;
          seen.add(other);
          next.push(other);
          out.push({ entity: e, relation: toRelation(r), depth: d, direction });
          if (out.length >= limit) return out;
        }
      }
      frontier = next;
    }
    return out;
  }

  /** Store a fact and tie it to the entities it is about. */
  addFact(input: Omit<NewDocInput, "kind"> & { entities?: string[] }): Promise<Doc> {
    const { entities, ...rest } = input;
    return this.putDoc({
      ...rest,
      kind: "fact",
      entityIds: [...(rest.entityIds ?? []), ...(entities ?? [])],
    });
  }

  /** The documents that mention an entity, newest first. */
  factsAbout(entityId: string, o: { viewer?: string; limit?: number } = {}): Doc[] {
    return this.d.db.docsForEntity(entityId, o.viewer, o.limit ?? 20).map(toDoc);
  }

  /** One employee's episodes, newest first. */
  episodesOf(employeeId: string, limit = 20): Doc[] {
    return this.d.db.docsOf("episode", employeeId, limit).map(toDoc);
  }

  stats(): { docs: number; vectors: number; entities: number; relations: number } {
    return this.d.db.counts();
  }

  // ---- internals -----------------------------------------------------------------------------

  private canSee(scope: Scope, owner: string | null, viewer?: string): boolean {
    return scope === "shared" || (viewer !== undefined && owner === viewer);
  }

  private hydrate(scored: { id: string; score: number }[], via: "text" | "vector"): Hit[] {
    const out: Hit[] = [];
    for (const s of scored) {
      const r = this.d.db.getDoc(s.id);
      if (r) out.push({ doc: toDoc(r), score: s.score, via });
    }
    return out;
  }
}
