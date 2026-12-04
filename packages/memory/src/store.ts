import { DatabaseSync } from "node:sqlite";
import { decodeVector, encodeVector } from "./embedding";
import { fail } from "./errors";

/*
 * SQLite storage for memory and the knowledge graph (`node:sqlite`, WAL, idempotent migrations
 * tracked in `memory_migrations`, and an FTS5 index where the SQLite build has one).
 *
 * What is and is not protected: text is stored in the clear so it can be indexed (ADR 0004). Keep
 * the vault folder on an encrypted volume. Everything written here has already passed through the
 * caller's scrubber; this layer never sees a secret value and does not try to find one.
 */

export type DocKind = "episode" | "fact" | "note";
export type Scope = "shared" | "private";

export interface DocRow {
  id: string;
  kind: DocKind;
  scope: Scope;
  owner: string | null;
  title: string;
  text: string;
  tags: string[];
  meta: Record<string, unknown>;
  tainted: boolean;
  taintSources: string[];
  createdAt: string;
  updatedAt: string;
}

export interface EntityRow {
  id: string;
  kind: string;
  name: string;
  norm: string;
  aliases: string[];
  props: Record<string, unknown>;
  scope: Scope;
  owner: string | null;
  tainted: boolean;
  taintSources: string[];
  createdAt: string;
  updatedAt: string;
}

export interface RelationRow {
  id: string;
  src: string;
  dst: string;
  type: string;
  weight: number;
  sourceDoc: string | null;
  tainted: boolean;
  taintSources: string[];
  createdAt: string;
  updatedAt: string;
}

export const MEMORY_MIGRATIONS: readonly { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
CREATE TABLE IF NOT EXISTS memory_docs (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL, owner TEXT,
  title TEXT NOT NULL, text TEXT NOT NULL, tags TEXT NOT NULL, meta TEXT NOT NULL,
  tainted INTEGER NOT NULL, taint_sources TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_docs_owner ON memory_docs (owner);
CREATE INDEX IF NOT EXISTS memory_docs_kind ON memory_docs (kind);
CREATE TABLE IF NOT EXISTS memory_vectors (
  doc_id TEXT PRIMARY KEY, embedder TEXT NOT NULL, dims INTEGER NOT NULL, vec BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_entities (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, norm TEXT NOT NULL, aliases TEXT NOT NULL,
  props TEXT NOT NULL, scope TEXT NOT NULL, owner TEXT, tainted INTEGER NOT NULL, taint_sources TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (kind, norm)
);
CREATE TABLE IF NOT EXISTS memory_aliases (alias TEXT NOT NULL, entity_id TEXT NOT NULL, PRIMARY KEY (alias, entity_id));
CREATE TABLE IF NOT EXISTS memory_relations (
  id TEXT PRIMARY KEY, src TEXT NOT NULL, dst TEXT NOT NULL, type TEXT NOT NULL, weight INTEGER NOT NULL,
  source_doc TEXT, tainted INTEGER NOT NULL, taint_sources TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (src, dst, type)
);
CREATE INDEX IF NOT EXISTS memory_relations_src ON memory_relations (src);
CREATE INDEX IF NOT EXISTS memory_relations_dst ON memory_relations (dst);
CREATE TABLE IF NOT EXISTS memory_doc_entities (doc_id TEXT NOT NULL, entity_id TEXT NOT NULL, PRIMARY KEY (doc_id, entity_id));
CREATE INDEX IF NOT EXISTS memory_doc_entities_entity ON memory_doc_entities (entity_id);
`,
  },
];

/**
 * The FTS5 index over `memory_docs` and the triggers that keep it in step.
 *
 * Kept out of the migrations because FTS5 is a compile-time module: Node 22's bundled SQLite ships
 * without it. A store must still open and work there, so the index is created only when the module
 * is there (`MemoryDb#syncFts`) and `fts()` scans instead when it is not.
 */
const MEMORY_FTS_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS memory_docs_fts USING fts5(
  title, text, tags, content='memory_docs', content_rowid='rowid', tokenize='porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS memory_docs_ai AFTER INSERT ON memory_docs BEGIN
  INSERT INTO memory_docs_fts (rowid, title, text, tags) VALUES (new.rowid, new.title, new.text, new.tags);
END;
CREATE TRIGGER IF NOT EXISTS memory_docs_ad AFTER DELETE ON memory_docs BEGIN
  INSERT INTO memory_docs_fts (memory_docs_fts, rowid, title, text, tags) VALUES ('delete', old.rowid, old.title, old.text, old.tags);
END;
CREATE TRIGGER IF NOT EXISTS memory_docs_au AFTER UPDATE ON memory_docs BEGIN
  INSERT INTO memory_docs_fts (memory_docs_fts, rowid, title, text, tags) VALUES ('delete', old.rowid, old.title, old.text, old.tags);
  INSERT INTO memory_docs_fts (rowid, title, text, tags) VALUES (new.rowid, new.title, new.text, new.tags);
END;
`;

const FTS_TRIGGERS = ["memory_docs_ai", "memory_docs_ad", "memory_docs_au"] as const;

/** FTS5 is compiled in or it is not; the compile options are the only cheap way to ask. */
const fts5Available = (db: DatabaseSync): boolean => {
  try {
    const r = db.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS f").get() as
      { f: number | bigint } | undefined;
    return Number(r?.f ?? 0) === 1;
  } catch {
    return false;
  }
};

/**
 * A rough porter stemmer for the scan used without FTS5: strip a common suffix so `deploying` still
 * finds `deploy` and `pipelines` finds `pipeline`. Crude on purpose; the index does this properly.
 */
const stem = (word: string): string => {
  if (word.length < 5) return word;
  for (const s of ["ing", "ies", "es", "ed", "s"])
    if (word.endsWith(s) && word.length - s.length >= 3) return word.slice(0, -s.length);
  return word;
};

type Row = Record<string, unknown>;
const json = (v: unknown): string => JSON.stringify(v);
const parseJson = <T>(s: unknown): T => JSON.parse(String(s)) as T;

const toDoc = (r: Row): DocRow => ({
  id: String(r["id"]),
  kind: r["kind"] as DocKind,
  scope: r["scope"] as Scope,
  owner: r["owner"] === null ? null : String(r["owner"]),
  title: String(r["title"]),
  text: String(r["text"]),
  tags: parseJson(r["tags"]),
  meta: parseJson(r["meta"]),
  tainted: r["tainted"] === 1,
  taintSources: parseJson(r["taint_sources"]),
  createdAt: String(r["created_at"]),
  updatedAt: String(r["updated_at"]),
});

const toEntity = (r: Row): EntityRow => ({
  id: String(r["id"]),
  kind: String(r["kind"]),
  name: String(r["name"]),
  norm: String(r["norm"]),
  aliases: parseJson(r["aliases"]),
  props: parseJson(r["props"]),
  scope: r["scope"] as Scope,
  owner: r["owner"] === null ? null : String(r["owner"]),
  tainted: r["tainted"] === 1,
  taintSources: parseJson(r["taint_sources"]),
  createdAt: String(r["created_at"]),
  updatedAt: String(r["updated_at"]),
});

const toRelation = (r: Row): RelationRow => ({
  id: String(r["id"]),
  src: String(r["src"]),
  dst: String(r["dst"]),
  type: String(r["type"]),
  weight: Number(r["weight"]),
  sourceDoc: r["source_doc"] === null ? null : String(r["source_doc"]),
  tainted: r["tainted"] === 1,
  taintSources: parseJson(r["taint_sources"]),
  createdAt: String(r["created_at"]),
  updatedAt: String(r["updated_at"]),
});

const merge = (a: string[], b: string[]): string[] => [...new Set([...a, ...b])];

/** Who is asking. A private row is visible to its owner only; a missing viewer sees shared rows. */
const visible = (alias: string): string =>
  `(${alias}.scope = 'shared' OR (${alias}.scope = 'private' AND ${alias}.owner = ?))`;

export class MemoryDb {
  readonly db: DatabaseSync;
  /**
   * Whether this SQLite build has FTS5. When it does not (Node 22), writes still work and text search
   * falls back to a scan; the index table is left alone so a build that has FTS5 can rebuild it.
   */
  readonly fts5: boolean;
  private depth = 0;

  /** `path` is a file path or ":memory:". */
  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS memory_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
    );
    this.fts5 = fts5Available(this.db);
    for (const m of MEMORY_MIGRATIONS) {
      this.transaction(() => {
        if (this.db.prepare("SELECT 1 FROM memory_migrations WHERE version = ?").get(m.version))
          return;
        this.db.exec(m.sql);
        this.db
          .prepare("INSERT INTO memory_migrations (version, applied_at) VALUES (?, ?)")
          .run(m.version, new Date(0).toISOString());
      });
    }
    this.syncFts();
  }

  /**
   * Bring the index in line with what this build can do. Without FTS5 the triggers are dropped: they
   * write to a virtual table this connection cannot open, so every document would fail to save. With
   * FTS5 they are (re)created, and if they were missing the index is rebuilt from `memory_docs`.
   */
  private syncFts(): void {
    if (!this.fts5) {
      for (const t of FTS_TRIGGERS) this.db.exec(`DROP TRIGGER IF EXISTS ${t}`);
      return;
    }
    this.transaction(() => {
      const had = Boolean(
        this.db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?")
          .get(FTS_TRIGGERS[0]),
      );
      this.db.exec(MEMORY_FTS_SQL);
      const docs = Number(
        (this.db.prepare("SELECT COUNT(*) AS n FROM memory_docs").get() as { n: number }).n,
      );
      if (!had && docs > 0)
        this.db.exec("INSERT INTO memory_docs_fts (memory_docs_fts) VALUES ('rebuild')");
    });
  }

  migrations(): number[] {
    return (
      this.db.prepare("SELECT version FROM memory_migrations ORDER BY version").all() as {
        version: number;
      }[]
    ).map((r) => r.version);
  }

  transaction<R>(fn: () => R): R {
    const sp = `sp_${this.depth}`;
    if (this.depth === 0) this.db.exec("BEGIN IMMEDIATE");
    else this.db.exec(`SAVEPOINT ${sp}`);
    this.depth++;
    try {
      const out = fn();
      if (out instanceof Promise) throw new TypeError("transaction: fn must be synchronous");
      this.depth--;
      if (this.depth === 0) this.db.exec("COMMIT");
      else this.db.exec(`RELEASE ${sp}`);
      return out;
    } catch (e) {
      this.depth--;
      if (this.depth === 0) this.db.exec("ROLLBACK");
      else this.db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
      throw e;
    }
  }

  close(): void {
    this.db.close();
  }

  // ---- documents -----------------------------------------------------------------------------

  /** Insert or replace a document. Taint only ever grows: a row that was tainted stays tainted. */
  upsertDoc(d: DocRow): DocRow {
    const old = this.getDoc(d.id);
    const tainted = d.tainted || (old?.tainted ?? false);
    const sources = merge(old?.taintSources ?? [], d.taintSources);
    this.db
      .prepare(
        `INSERT INTO memory_docs (id, kind, scope, owner, title, text, tags, meta, tainted, taint_sources, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, scope = excluded.scope, owner = excluded.owner, title = excluded.title,
           text = excluded.text, tags = excluded.tags, meta = excluded.meta, tainted = excluded.tainted,
           taint_sources = excluded.taint_sources, updated_at = excluded.updated_at`,
      )
      .run(
        d.id,
        d.kind,
        d.scope,
        d.owner,
        d.title,
        d.text,
        json(d.tags),
        json(d.meta),
        tainted ? 1 : 0,
        json(sources),
        old?.createdAt ?? d.createdAt,
        d.updatedAt,
      );
    return this.getDoc(d.id) as DocRow;
  }

  getDoc(id: string): DocRow | undefined {
    const r = this.db.prepare("SELECT * FROM memory_docs WHERE id = ?").get(id) as Row | undefined;
    return r ? toDoc(r) : undefined;
  }

  deleteDoc(id: string): boolean {
    return this.transaction(() => {
      this.db.prepare("DELETE FROM memory_vectors WHERE doc_id = ?").run(id);
      this.db.prepare("DELETE FROM memory_doc_entities WHERE doc_id = ?").run(id);
      return Number(this.db.prepare("DELETE FROM memory_docs WHERE id = ?").run(id).changes) > 0;
    });
  }

  /**
   * Full-text search over `terms` (plain words, as `ftsQuery` makes them).
   *
   * With FTS5: BM25 over the index (title counts most, then tags, then text) and the porter stemmer.
   * Without it: a scan of the same three columns, weighted the same way, matching a rough stem of
   * each word. The scan is slower and blunter; it interpolates nothing, so it cannot be injected.
   */
  fts(
    terms: readonly string[],
    viewer: string | undefined,
    kinds: readonly DocKind[] | undefined,
    limit: number,
  ): { id: string; score: number }[] {
    if (terms.length === 0) return [];
    const kindSql = kinds?.length ? ` AND d.kind IN (${kinds.map(() => "?").join(",")})` : "";
    if (this.fts5) {
      const match = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
      const rows = this.db
        .prepare(
          `SELECT d.id AS id, bm25(memory_docs_fts, 5.0, 1.0, 2.0) AS rank
           FROM memory_docs_fts JOIN memory_docs d ON d.rowid = memory_docs_fts.rowid
           WHERE memory_docs_fts MATCH ? AND ${visible("d")}${kindSql}
           ORDER BY rank, d.id LIMIT ?`,
        )
        .all(match, viewer ?? null, ...(kinds ?? []), limit) as { id: string; rank: number }[];
      return rows.map((r) => ({ id: r.id, score: -r.rank }));
    }
    const stems = [...new Set(terms.map(stem))];
    const cols: [column: string, weight: number][] = [
      ["title", 5],
      ["tags", 2],
      ["text", 1],
    ];
    const score = cols
      .map(([c, w]) => `((${stems.map(() => `instr(lower(d.${c}), ?) > 0`).join(" OR ")}) * ${w})`)
      .join(" + ");
    // One placeholder per (column, stem), in the order the score expression lists them.
    const params: (string | number | null)[] = cols.flatMap(() => stems);
    const rows = this.db
      .prepare(
        `SELECT id, score FROM (
           SELECT d.id AS id, ${score} AS score FROM memory_docs d
           WHERE ${visible("d")}${kindSql}
         ) WHERE score > 0 ORDER BY score DESC, id LIMIT ?`,
      )
      .all(...params, viewer ?? null, ...(kinds ?? []), limit) as { id: string; score: number }[];
    return rows.map((r) => ({ id: r.id, score: r.score }));
  }

  // ---- vectors -------------------------------------------------------------------------------

  setVector(docId: string, embedder: string, vec: Float32Array): void {
    this.db
      .prepare(
        "INSERT INTO memory_vectors (doc_id, embedder, dims, vec) VALUES (?, ?, ?, ?) ON CONFLICT(doc_id) DO UPDATE SET embedder = excluded.embedder, dims = excluded.dims, vec = excluded.vec",
      )
      .run(docId, embedder, vec.length, encodeVector(vec));
  }

  /** Vectors of visible documents made by one embedder. Vectors from another embedder are never returned. */
  vectors(
    embedder: string,
    viewer: string | undefined,
    kinds?: readonly DocKind[],
  ): { id: string; vec: Float32Array }[] {
    const kindSql = kinds?.length ? ` AND d.kind IN (${kinds.map(() => "?").join(",")})` : "";
    const rows = this.db
      .prepare(
        `SELECT v.doc_id AS id, v.vec AS vec FROM memory_vectors v JOIN memory_docs d ON d.id = v.doc_id WHERE v.embedder = ? AND ${visible("d")}${kindSql}`,
      )
      .all(embedder, viewer ?? null, ...(kinds ?? [])) as { id: string; vec: Uint8Array }[];
    return rows.map((r) => ({ id: r.id, vec: decodeVector(r.vec) }));
  }

  /** One owner's documents of a kind, newest first. */
  docsOf(kind: DocKind, owner: string, limit: number): DocRow[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM memory_docs WHERE kind = ? AND owner = ? ORDER BY updated_at DESC, id LIMIT ?",
        )
        .all(kind, owner, limit) as Row[]
    ).map(toDoc);
  }

  /** Documents with no vector from `embedder` yet (new ones, or ones made by an older embedder). */
  docsNeedingVectors(embedder: string, limit: number): DocRow[] {
    const rows = this.db
      .prepare(
        "SELECT d.* FROM memory_docs d LEFT JOIN memory_vectors v ON v.doc_id = d.id AND v.embedder = ? WHERE v.doc_id IS NULL ORDER BY d.id LIMIT ?",
      )
      .all(embedder, limit) as Row[];
    return rows.map(toDoc);
  }

  // ---- entities and relations ----------------------------------------------------------------

  upsertEntity(e: EntityRow): EntityRow {
    const old = this.db.prepare("SELECT * FROM memory_entities WHERE id = ?").get(e.id) as
      Row | undefined;
    const prev = old ? toEntity(old) : undefined;
    const merged: EntityRow = prev
      ? {
          ...prev,
          name: e.name,
          aliases: merge(prev.aliases, e.aliases),
          props: { ...prev.props, ...e.props },
          tainted: prev.tainted || e.tainted,
          taintSources: merge(prev.taintSources, e.taintSources),
          updatedAt: e.updatedAt,
        }
      : e;
    this.db
      .prepare(
        `INSERT INTO memory_entities (id, kind, name, norm, aliases, props, scope, owner, tainted, taint_sources, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, aliases = excluded.aliases, props = excluded.props,
           tainted = excluded.tainted, taint_sources = excluded.taint_sources, updated_at = excluded.updated_at`,
      )
      .run(
        merged.id,
        merged.kind,
        merged.name,
        merged.norm,
        json(merged.aliases),
        json(merged.props),
        merged.scope,
        merged.owner,
        merged.tainted ? 1 : 0,
        json(merged.taintSources),
        merged.createdAt,
        merged.updatedAt,
      );
    this.db.prepare("DELETE FROM memory_aliases WHERE entity_id = ?").run(merged.id);
    for (const a of merged.aliases)
      this.db
        .prepare("INSERT OR IGNORE INTO memory_aliases (alias, entity_id) VALUES (?, ?)")
        .run(a, merged.id);
    return merged;
  }

  getEntity(id: string): EntityRow | undefined {
    const r = this.db.prepare("SELECT * FROM memory_entities WHERE id = ?").get(id) as
      Row | undefined;
    return r ? toEntity(r) : undefined;
  }

  /** Entities whose normalised name or alias starts with, or contains, `norm`; exact matches first. */
  findEntities(o: { norm?: string; kind?: string; viewer?: string; limit: number }): EntityRow[] {
    const where: string[] = [visible("e")];
    const params: (string | number | null)[] = [o.viewer ?? null];
    if (o.kind) {
      where.push("e.kind = ?");
      params.push(o.kind);
    }
    let order = "e.kind, e.norm";
    if (o.norm) {
      const like = `%${o.norm.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push(
        "(e.norm LIKE ? ESCAPE '\\' OR e.id IN (SELECT entity_id FROM memory_aliases WHERE alias LIKE ? ESCAPE '\\'))",
      );
      params.push(like, like);
      order = "(e.norm = ?) DESC, e.kind, e.norm";
      params.push(o.norm);
    }
    const rows = this.db
      .prepare(
        `SELECT e.* FROM memory_entities e WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ?`,
      )
      .all(...params, o.limit) as Row[];
    return rows.map(toEntity);
  }

  /** Add to a relation's weight (or create it). Taint only grows. */
  upsertRelation(r: RelationRow): RelationRow {
    const old = this.db
      .prepare("SELECT * FROM memory_relations WHERE src = ? AND dst = ? AND type = ?")
      .get(r.src, r.dst, r.type) as Row | undefined;
    const prev = old ? toRelation(old) : undefined;
    const next: RelationRow = prev
      ? {
          ...prev,
          weight: prev.weight + r.weight,
          sourceDoc: r.sourceDoc ?? prev.sourceDoc,
          tainted: prev.tainted || r.tainted,
          taintSources: merge(prev.taintSources, r.taintSources),
          updatedAt: r.updatedAt,
        }
      : r;
    this.db
      .prepare(
        `INSERT INTO memory_relations (id, src, dst, type, weight, source_doc, tainted, taint_sources, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET weight = excluded.weight, source_doc = excluded.source_doc, tainted = excluded.tainted,
           taint_sources = excluded.taint_sources, updated_at = excluded.updated_at`,
      )
      .run(
        next.id,
        next.src,
        next.dst,
        next.type,
        next.weight,
        next.sourceDoc,
        next.tainted ? 1 : 0,
        json(next.taintSources),
        next.createdAt,
        next.updatedAt,
      );
    return next;
  }

  relations(o: { src?: string; dst?: string; type?: string; limit: number }): RelationRow[] {
    const where: string[] = ["1 = 1"];
    const params: (string | number)[] = [];
    for (const [col, v] of [
      ["src", o.src],
      ["dst", o.dst],
      ["type", o.type],
    ] as const) {
      if (v !== undefined) {
        where.push(`${col} = ?`);
        params.push(v);
      }
    }
    return (
      this.db
        .prepare(
          `SELECT * FROM memory_relations WHERE ${where.join(" AND ")} ORDER BY weight DESC, id LIMIT ?`,
        )
        .all(...params, o.limit) as Row[]
    ).map(toRelation);
  }

  /** Replace the entities a document is about. */
  linkDoc(docId: string, entityIds: readonly string[]): void {
    this.db.prepare("DELETE FROM memory_doc_entities WHERE doc_id = ?").run(docId);
    for (const id of new Set(entityIds)) {
      if (!this.getEntity(id)) fail("not-found", `entity ${id} does not exist`);
      this.db
        .prepare("INSERT INTO memory_doc_entities (doc_id, entity_id) VALUES (?, ?)")
        .run(docId, id);
    }
  }

  docsForEntity(entityId: string, viewer: string | undefined, limit: number): DocRow[] {
    const rows = this.db
      .prepare(
        `SELECT d.* FROM memory_docs d JOIN memory_doc_entities l ON l.doc_id = d.id WHERE l.entity_id = ? AND ${visible("d")} ORDER BY d.updated_at DESC, d.id LIMIT ?`,
      )
      .all(entityId, viewer ?? null, limit) as Row[];
    return rows.map(toDoc);
  }

  entitiesForDoc(docId: string): string[] {
    return (
      this.db
        .prepare("SELECT entity_id FROM memory_doc_entities WHERE doc_id = ? ORDER BY entity_id")
        .all(docId) as { entity_id: string }[]
    ).map((r) => r.entity_id);
  }

  counts(): { docs: number; vectors: number; entities: number; relations: number } {
    const n = (t: string): number =>
      Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
    return {
      docs: n("memory_docs"),
      vectors: n("memory_vectors"),
      entities: n("memory_entities"),
      relations: n("memory_relations"),
    };
  }
}
