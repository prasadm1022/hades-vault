import { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import { fail } from "./errors";
import { COLLECTIONS, COLLECTION_NAMES, type CollectionName } from "./records";

/** Equality filter on top-level primitive fields. Undefined values are ignored. */
export type Where<T> = Partial<{
  [K in keyof T]: NonNullable<T[K]> extends string | number | boolean ? NonNullable<T[K]> : never;
}>;

export interface Collection<T extends { id: string }> {
  get(id: string): T | undefined;
  /** Like `get`, but throws LearningError "not-found". */
  require(id: string): T;
  /** Insert or replace. Validated with the record schema; an invalid record is refused. */
  put(value: T): T;
  delete(id: string): boolean;
  /** Ordered by id ascending. Callers sort by timestamp when time order matters. */
  list(where?: Where<T>): T[];
}

type Rec<N extends CollectionName> = z.infer<(typeof COLLECTIONS)[N]>;
export type Collections = { [N in CollectionName]: Collection<Rec<N>> };

/**
 * The learning plane's persistence. Methods are synchronous (node:sqlite is), so a transaction can
 * span several collections atomically. Never await inside `transaction`.
 */
export type LearningStore = Collections & {
  /** Run `fn` atomically: every write inside commits together or not at all. Nests. */
  transaction<R>(fn: () => R): R;
  close(): void;
};

const matches = <T>(v: T, where: Where<T> | undefined): boolean => {
  if (!where) return true;
  for (const [k, want] of Object.entries(where)) {
    if (want === undefined) continue;
    if ((v as Record<string, unknown>)[k] !== want) return false;
  }
  return true;
};

const build = (make: <N extends CollectionName>(name: N) => Collection<Rec<N>>): Collections => {
  const out: Record<string, unknown> = {};
  for (const n of COLLECTION_NAMES) out[n] = make(n);
  return out as Collections;
};

/** In-memory store for tests and the offline demo. Records are cloned in and out, so callers cannot alias them. */
export function createMemoryStore(): LearningStore {
  const data = new Map<CollectionName, Map<string, unknown>>();
  for (const n of COLLECTION_NAMES) data.set(n, new Map());

  const collections = build(<N extends CollectionName>(name: N): Collection<Rec<N>> => {
    type T = Rec<N>;
    const schema = COLLECTIONS[name] as unknown as z.ZodType<T>;
    const m = data.get(name) as Map<string, T>;
    const self: Collection<T> = {
      get: (id) => {
        const v = m.get(id);
        return v === undefined ? undefined : structuredClone(v);
      },
      require: (id) => self.get(id) ?? fail("not-found", `${name}: ${id} not found`),
      put: (value) => {
        const v = schema.parse(value);
        m.set((v as { id: string }).id, structuredClone(v));
        return structuredClone(v);
      },
      delete: (id) => m.delete(id),
      list: (where) =>
        [...m.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([, v]) => v)
          .filter((v) => matches(v, where as Where<T>))
          .map((v) => structuredClone(v)),
    };
    return self;
  });

  return {
    ...collections,
    transaction<R>(fn: () => R): R {
      // Snapshot at every level so a nested failure that the caller catches is undone too.
      const snapshot = new Map([...data.entries()].map(([k, v]) => [k, new Map(v)] as const));
      try {
        const out = fn();
        if (out instanceof Promise) throw new TypeError("transaction: fn must be synchronous");
        return out;
      } catch (e) {
        // Restore in place: the collections above hold references to these very maps.
        for (const [k, saved] of snapshot) {
          const live = data.get(k) as Map<string, unknown>;
          live.clear();
          for (const [id, v] of saved) live.set(id, v);
        }
        throw e;
      }
    },
    close() {},
  } as LearningStore;
}

const tableName = (n: CollectionName): string =>
  `learning_${n.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`;

/**
 * Migrations are append-only. Each runs once inside a transaction and is recorded in
 * learning_migrations, so opening the same file again (or twice at once) is a no-op.
 */
export const LEARNING_MIGRATIONS: readonly { version: number; sql: string }[] = [
  {
    version: 1,
    sql: COLLECTION_NAMES.map(
      (n) =>
        `CREATE TABLE IF NOT EXISTS ${tableName(n)} (id TEXT PRIMARY KEY, data TEXT NOT NULL);`,
    ).join("\n"),
  },
  {
    version: 2,
    // The lookups the plane does on every run: traces by task type, run or employee; lessons by trace; runs by employee and task.
    sql: [
      `CREATE INDEX IF NOT EXISTS learning_traces_task ON learning_traces (json_extract(data, '$.taskType'));`,
      `CREATE INDEX IF NOT EXISTS learning_traces_run ON learning_traces (json_extract(data, '$.runId'));`,
      `CREATE INDEX IF NOT EXISTS learning_traces_employee ON learning_traces (json_extract(data, '$.employeeId'));`,
      `CREATE INDEX IF NOT EXISTS learning_lessons_trace ON learning_lessons (json_extract(data, '$.traceId'));`,
      `CREATE INDEX IF NOT EXISTS learning_grad_runs_emp ON learning_grad_runs (json_extract(data, '$.employeeId'), json_extract(data, '$.taskType'));`,
      `CREATE INDEX IF NOT EXISTS learning_scores_task ON learning_scores (json_extract(data, '$.taskType'));`,
    ].join("\n"),
  },
];

const FIELD = /^[A-Za-z][A-Za-z0-9]*$/;

export type SqliteLearningStore = LearningStore & { migrations(): number[] };

/** SQLite store (`node:sqlite`). `path` is a file path or ":memory:". */
export function openSqliteStore(path: string): SqliteLearningStore {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  let depth = 0;

  const transaction = <R>(fn: () => R): R => {
    const sp = `sp_${depth}`;
    if (depth === 0) db.exec("BEGIN IMMEDIATE");
    else db.exec(`SAVEPOINT ${sp}`);
    depth++;
    try {
      const out = fn();
      if (out instanceof Promise) throw new TypeError("transaction: fn must be synchronous");
      depth--;
      if (depth === 0) db.exec("COMMIT");
      else db.exec(`RELEASE ${sp}`);
      return out;
    } catch (e) {
      depth--;
      if (depth === 0) db.exec("ROLLBACK");
      else db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
      throw e;
    }
  };

  db.exec(
    "CREATE TABLE IF NOT EXISTS learning_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
  );
  for (const m of LEARNING_MIGRATIONS) {
    transaction(() => {
      if (db.prepare("SELECT 1 FROM learning_migrations WHERE version = ?").get(m.version)) return;
      db.exec(m.sql);
      db.prepare("INSERT INTO learning_migrations (version, applied_at) VALUES (?, ?)").run(
        m.version,
        new Date(0).toISOString(),
      );
    });
  }

  const collections = build(<N extends CollectionName>(name: N): Collection<Rec<N>> => {
    type T = Rec<N>;
    const schema = COLLECTIONS[name] as unknown as z.ZodType<T>;
    const table = tableName(name);
    const getStmt = db.prepare(`SELECT data FROM ${table} WHERE id = ?`);
    const putStmt = db.prepare(
      `INSERT INTO ${table} (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
    );
    const delStmt = db.prepare(`DELETE FROM ${table} WHERE id = ?`);
    // Rows are re-validated on read: a corrupted or hand-edited row fails closed.
    const parse = (s: unknown): T => schema.parse(JSON.parse(String(s)));
    const self: Collection<T> = {
      get: (id) => {
        const row = getStmt.get(id) as { data: string } | undefined;
        return row ? parse(row.data) : undefined;
      },
      require: (id) => self.get(id) ?? fail("not-found", `${name}: ${id} not found`),
      put: (value) => {
        const v = schema.parse(value);
        putStmt.run((v as { id: string }).id, JSON.stringify(v));
        return v;
      },
      delete: (id) => Number(delStmt.run(id).changes) > 0,
      list: (where) => {
        const clauses: string[] = [];
        const params: (string | number)[] = [];
        for (const [k, v] of Object.entries(where ?? {})) {
          if (v === undefined) continue;
          if (!FIELD.test(k)) fail("invalid-input", `bad filter field ${k}`);
          clauses.push(`json_extract(data, '$.${k}') = ?`);
          params.push(typeof v === "boolean" ? (v ? 1 : 0) : (v as string | number));
        }
        const sql = `SELECT data FROM ${table}${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""} ORDER BY id`;
        return (db.prepare(sql).all(...params) as { data: string }[]).map((r) => parse(r.data));
      },
    };
    return self;
  });

  return {
    ...collections,
    transaction,
    close: () => db.close(),
    migrations: () =>
      (
        db.prepare("SELECT version FROM learning_migrations ORDER BY version").all() as {
          version: number;
        }[]
      ).map((r) => r.version),
  } as SqliteLearningStore;
}
