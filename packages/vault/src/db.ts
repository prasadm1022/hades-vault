/**
 * Thin wrapper over node:sqlite (`DatabaseSync`). Nothing outside this file imports
 * node:sqlite, so swapping in SQLCipher later (HV-112) touches one module.
 *
 * Settings: WAL, synchronous=FULL (a committed audit entry survives power loss),
 * foreign keys on, secure_delete on (freed pages are zeroed, so deleted ciphertext does not
 * linger), trusted_schema off.
 *
 * Migrations are scoped: other packages add their own tables to the same database with their
 * own scope name and an independent version counter.
 */
import { closeSync, existsSync, openSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { sha256Hex } from "@hades/schemas";
import { VaultError } from "./errors";

export type SqlValue = SQLInputValue;
export type Row = Record<string, unknown>;

export interface Migration {
  /** Positive, strictly increasing within a scope. Never renumber a shipped migration. */
  version: number;
  name: string;
  /** SQL text (checksummed, so editing a shipped migration is detected) or a function. */
  up: string | ((db: Db) => void);
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
export function assertIdentifier(name: string, what = "identifier"): void {
  if (!IDENT.test(name)) throw new VaultError("INVALID", `bad SQL ${what}`);
}

export class Db {
  readonly path: string;
  #db: DatabaseSync;
  #depth = 0;
  #closed = false;

  private constructor(path: string, db: DatabaseSync) {
    this.path = path;
    this.#db = db;
  }

  static open(path: string): Db {
    if (path !== ":memory:" && !existsSync(path)) {
      // Create the file ourselves so it is 0600 from the first byte (WAL/SHM inherit it).
      closeSync(openSync(path, "a", 0o600));
    }
    const raw = new DatabaseSync(path);
    const db = new Db(path, raw);
    raw.exec("PRAGMA busy_timeout = 5000");
    if (path !== ":memory:") raw.exec("PRAGMA journal_mode = WAL");
    raw.exec("PRAGMA synchronous = FULL");
    raw.exec("PRAGMA foreign_keys = ON");
    raw.exec("PRAGMA secure_delete = ON");
    raw.exec("PRAGMA trusted_schema = OFF");
    raw.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      scope TEXT NOT NULL,
      version INTEGER NOT NULL,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL,
      PRIMARY KEY (scope, version)
    ) STRICT`);
    return db;
  }

  get isOpen(): boolean {
    return !this.#closed;
  }

  exec(sql: string): void {
    this.#db.exec(sql);
  }

  run(sql: string, ...params: SqlValue[]): { changes: number; lastInsertRowid: number | bigint } {
    const r = this.#db.prepare(sql).run(...params);
    return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid };
  }

  get<T extends Row = Row>(sql: string, ...params: SqlValue[]): T | undefined {
    return this.#db.prepare(sql).get(...params) as T | undefined;
  }

  all<T extends Row = Row>(sql: string, ...params: SqlValue[]): T[] {
    return this.#db.prepare(sql).all(...params) as T[];
  }

  /**
   * Runs `fn` in a transaction. The outermost call is `BEGIN IMMEDIATE`, so it takes the write
   * lock up front (no lock-upgrade deadlocks between two vault processes); nested calls are
   * savepoints. `fn` must be synchronous: an async callback would leave the transaction open
   * across awaits, so a returned promise is rejected.
   */
  transaction<T>(fn: () => T): T {
    const outer = this.#depth === 0;
    const sp = `hv_sp_${this.#depth}`;
    this.#db.exec(outer ? "BEGIN IMMEDIATE" : `SAVEPOINT ${sp}`);
    this.#depth++;
    try {
      const result = fn();
      if (result !== null && typeof result === "object" && "then" in result) {
        throw new VaultError("INVALID", "transaction callbacks must be synchronous");
      }
      this.#depth--;
      this.#db.exec(outer ? "COMMIT" : `RELEASE ${sp}`);
      return result;
    } catch (e) {
      this.#depth--;
      try {
        if (outer) this.#db.exec("ROLLBACK");
        else this.#db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
      } catch {
        // The original error is the useful one.
      }
      throw e;
    }
  }

  /**
   * Applies pending migrations of `scope` in order, each in its own transaction. Safe to call on
   * every start. Refuses (fails closed) if a shipped migration was edited, a version is
   * missing or duplicated, or the database was written by a newer build.
   */
  migrate(scope: string, migrations: readonly Migration[]): { applied: number[] } {
    assertIdentifier(scope, "migration scope");
    const sorted = [...migrations].sort((a, b) => a.version - b.version);
    sorted.forEach((m, i) => {
      if (!Number.isInteger(m.version) || m.version < 1) {
        throw new VaultError("INVALID", "migration versions are positive integers");
      }
      if (i > 0 && sorted[i - 1]!.version === m.version) {
        throw new VaultError("INVALID", `duplicate migration version ${m.version}`);
      }
    });
    const done = new Map(
      this.all<{ version: number; checksum: string }>(
        "SELECT version, checksum FROM schema_migrations WHERE scope = ?",
        scope,
      ).map((r) => [Number(r.version), r.checksum]),
    );
    const known = new Set(sorted.map((m) => m.version));
    for (const v of done.keys()) {
      if (!known.has(v)) {
        throw new VaultError("INVALID", `database has migration ${scope}/${v} this build lacks`);
      }
    }
    const applied: number[] = [];
    for (const m of sorted) {
      const checksum = typeof m.up === "string" ? sha256Hex(m.up) : sha256Hex(`fn:${m.name}`);
      const prior = done.get(m.version);
      if (prior !== undefined) {
        if (prior !== checksum) {
          throw new VaultError("INVALID", `migration ${scope}/${m.version} was modified`);
        }
        continue;
      }
      this.transaction(() => {
        if (typeof m.up === "string") this.exec(m.up);
        else m.up(this);
        this.run(
          "INSERT INTO schema_migrations (scope, version, name, checksum, applied_at) VALUES (?, ?, ?, ?, ?)",
          scope,
          m.version,
          m.name,
          checksum,
          new Date().toISOString(),
        );
      });
      applied.push(m.version);
    }
    return { applied };
  }

  schemaVersion(scope: string): number {
    const r = this.get<{ v: number | null }>(
      "SELECT MAX(version) AS v FROM schema_migrations WHERE scope = ?",
      scope,
    );
    return Number(r?.v ?? 0);
  }

  /**
   * Creates an FTS5 index over `columns`. NOTE: FTS5 stores and indexes text in plaintext; see
   * the README. Only put text here that you accept being readable by anyone with the file.
   */
  createFts(name: string, columns: readonly string[]): void {
    assertIdentifier(name, "table name");
    if (columns.length === 0) throw new VaultError("INVALID", "FTS needs at least one column");
    for (const c of columns) assertIdentifier(c, "column name");
    this.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS ${name} USING fts5(${columns.join(", ")}, tokenize = 'unicode61')`,
    );
  }

  close(): void {
    // Track this ourselves: `DatabaseSync.isOpen` is undefined on Node 22, so trusting it here
    // skipped the close entirely and leaked the file handle (EBUSY on Windows when the vault
    // directory was deleted).
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // Another connection may hold the WAL; closing is still correct.
    }
    this.#db.close();
  }
}
