/**
 * The persistent `Store`, on top of the vault's SQLite layer (`@hades/vault`'s `Db`).
 *
 * One table, `vaultd_kv(key, value, updated_at)`, with JSON values: cards, receipts, taint,
 * run counters, revocations, the kill switch. It lives in the vault's own `vault.sqlite` (same
 * 0600 file, WAL, `synchronous=FULL`), so one directory is the whole state and a restart finds
 * it as it was.
 *
 * Not encrypted at rest in v0.1: the vault does not hand out a field cipher, so these rows are
 * plaintext like the other plaintext columns listed in the vault README. They hold card titles
 * and facts, receipt ids and signatures, taint source labels and counters; never a secret value,
 * a signing key or a token (those are not stored at all).
 */
import type { Db, Migration } from "@hades/vault";
import type { ClockPort } from "@hades/schemas";
import type { Store } from "./store";

export const VAULTD_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "vaultd-kv",
    up: `CREATE TABLE vaultd_kv (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT`,
  },
];

const MAX_KEY = 512;

export class SqliteStore implements Store {
  constructor(
    private readonly db: Db,
    private readonly clock: ClockPort = { now: () => new Date() },
  ) {
    db.migrate("vaultd", VAULTD_MIGRATIONS);
  }

  private checked(key: string): string {
    if (typeof key !== "string" || key.length === 0 || key.length > MAX_KEY)
      throw new TypeError("store: bad key");
    return key;
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const row = this.db.get<{ value: string }>(
      "SELECT value FROM vaultd_kv WHERE key = ?",
      this.checked(key),
    );
    return row === undefined ? undefined : (JSON.parse(row.value) as T);
  }

  async put(key: string, value: unknown): Promise<void> {
    const raw = JSON.stringify(value);
    if (raw === undefined) throw new TypeError("store: value is not JSON-serialisable");
    this.db.run(
      `INSERT INTO vaultd_kv (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      this.checked(key),
      raw,
      this.clock.now().toISOString(),
    );
  }

  async delete(key: string): Promise<void> {
    this.db.run("DELETE FROM vaultd_kv WHERE key = ?", this.checked(key));
  }

  async list<T = unknown>(prefix: string): Promise<Array<{ key: string; value: T }>> {
    // substr, not LIKE: `%` and `_` in a prefix are ordinary characters here.
    const rows = this.db.all<{ key: string; value: string }>(
      "SELECT key, value FROM vaultd_kv WHERE substr(key, 1, ?) = ? ORDER BY key",
      [...prefix].length,
      prefix,
    );
    return rows.map((r) => ({ key: r.key, value: JSON.parse(r.value) as T }));
  }
}
