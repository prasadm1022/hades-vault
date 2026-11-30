import { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import { fail } from "../errors";
import {
  COLLECTION_NAMES,
  COLLECTIONS,
  type Collection,
  type CollectionName,
  type OrgStore,
  type Where,
} from "./types";

/**
 * Migrations are append-only. Each runs once inside a transaction and is recorded in
 * org_migrations, so opening the same file again (or twice at once) is a no-op.
 */
const tableName = (n: CollectionName): string =>
  `org_${n.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`;

export const ORG_MIGRATIONS: readonly { version: number; sql: string }[] = [
  {
    version: 1,
    sql: COLLECTION_NAMES.map(
      (n) =>
        `CREATE TABLE IF NOT EXISTS ${tableName(n)} (id TEXT PRIMARY KEY, data TEXT NOT NULL);`,
    ).join("\n"),
  },
  {
    version: 2,
    // Lookups the core does often: tickets by charter, employees and teams by department.
    sql: [
      `CREATE INDEX IF NOT EXISTS org_tickets_charter ON org_tickets (json_extract(data, '$.charterId'));`,
      `CREATE INDEX IF NOT EXISTS org_employees_dept ON org_employees (json_extract(data, '$.department'));`,
      `CREATE INDEX IF NOT EXISTS org_teams_dept ON org_teams (json_extract(data, '$.department'));`,
    ].join("\n"),
  },
];

const FIELD = /^[A-Za-z][A-Za-z0-9]*$/;

export class SqliteOrgStore implements OrgStore {
  private readonly db: DatabaseSync;
  private depth = 0;

  readonly goals;
  readonly charters;
  readonly tickets;
  readonly employees;
  readonly teams;
  readonly budgets;
  readonly sopRuns;
  readonly decisions;
  readonly vetoes;
  readonly cardLinks;
  readonly levels;

  /** `path` is a file path or ":memory:". */
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;",
    );
    this.migrate();
    this.goals = this.collection("goals");
    this.charters = this.collection("charters");
    this.tickets = this.collection("tickets");
    this.employees = this.collection("employees");
    this.teams = this.collection("teams");
    this.budgets = this.collection("budgets");
    this.sopRuns = this.collection("sopRuns");
    this.decisions = this.collection("decisions");
    this.vetoes = this.collection("vetoes");
    this.cardLinks = this.collection("cardLinks");
    this.levels = this.collection("levels");
  }

  /** Applied migration versions, ascending. */
  migrations(): number[] {
    return (
      this.db.prepare("SELECT version FROM org_migrations ORDER BY version").all() as {
        version: number;
      }[]
    ).map((r) => r.version);
  }

  private migrate(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS org_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
    );
    for (const m of ORG_MIGRATIONS) {
      this.transaction(() => {
        const done = this.db
          .prepare("SELECT 1 FROM org_migrations WHERE version = ?")
          .get(m.version);
        if (done) return;
        this.db.exec(m.sql);
        this.db
          .prepare("INSERT INTO org_migrations (version, applied_at) VALUES (?, ?)")
          .run(m.version, new Date(0).toISOString());
      });
    }
  }

  private collection<N extends CollectionName>(
    name: N,
  ): Collection<z.infer<(typeof COLLECTIONS)[N]>> {
    type T = z.infer<(typeof COLLECTIONS)[N]>;
    const schema = COLLECTIONS[name] as unknown as z.ZodType<T>;
    const table = tableName(name);
    const getStmt = this.db.prepare(`SELECT data FROM ${table} WHERE id = ?`);
    const putStmt = this.db.prepare(
      `INSERT INTO ${table} (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
    );
    const delStmt = this.db.prepare(`DELETE FROM ${table} WHERE id = ?`);
    // Stored rows are re-validated on read: a corrupted or hand-edited row fails closed.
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
      list: (where?: Where<T>) => {
        const clauses: string[] = [];
        const params: (string | number)[] = [];
        for (const [k, v] of Object.entries(where ?? {})) {
          if (v === undefined) continue;
          if (!FIELD.test(k)) fail("invalid-input", `bad filter field ${k}`);
          clauses.push(`json_extract(data, '$.${k}') = ?`);
          params.push(typeof v === "boolean" ? (v ? 1 : 0) : (v as string | number));
        }
        const sql = `SELECT data FROM ${table}${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""} ORDER BY id`;
        return (this.db.prepare(sql).all(...params) as { data: string }[]).map((r) =>
          parse(r.data),
        );
      },
    };
    return self;
  }

  transaction<R>(fn: () => R): R {
    const sp = `sp_${this.depth}`;
    if (this.depth === 0) this.db.exec("BEGIN IMMEDIATE");
    else this.db.exec(`SAVEPOINT ${sp}`);
    this.depth++;
    try {
      const out = fn();
      if (out instanceof Promise) {
        throw new TypeError("OrgStore.transaction: fn must be synchronous");
      }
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
}
