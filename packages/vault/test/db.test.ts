import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Db, type Migration } from "../src/db";
import { FieldCipher } from "../src/fields";
import { isVaultError } from "../src/errors";
import { KeyRing } from "../src/keystore";

/** FTS5 is a compile-time module and Node 22's bundled SQLite does not have it. */
const hasFts5 = (): boolean => {
  const probe = new DatabaseSync(":memory:");
  try {
    const row = probe.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS f").get() as {
      f: number;
    };
    return Number(row.f) === 1;
  } finally {
    probe.close();
  }
};

let dir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hv-db-"));
  db = Db.open(join(dir, "vault.sqlite"));
});
afterEach(() => {
  if (db.isOpen) db.close();
  rmSync(dir, { recursive: true, force: true });
});

const M1: Migration = {
  version: 1,
  name: "notes",
  up: "CREATE TABLE notes (id TEXT PRIMARY KEY, body BLOB) STRICT",
};
const M2: Migration = {
  version: 2,
  name: "notes-ts",
  up: (d) => d.exec("ALTER TABLE notes ADD COLUMN ts TEXT"),
};

describe("Db", () => {
  it("uses WAL and a 0600 file", () => {
    expect(db.get<{ journal_mode: string }>("PRAGMA journal_mode")?.journal_mode).toBe("wal");
    expect(db.get<{ foreign_keys: number }>("PRAGMA foreign_keys")?.foreign_keys).toBe(1);
    if (process.platform !== "win32") {
      expect(statSync(join(dir, "vault.sqlite")).mode & 0o777).toBe(0o600);
    }
  });

  it("close really releases the file, and twice is safe", () => {
    expect(db.isOpen).toBe(true);
    db.close();
    expect(db.isOpen).toBe(false);
    // On Windows an open handle makes this throw EBUSY; on POSIX it passes either way. The
    // regression it guards: `DatabaseSync.isOpen` is undefined on Node 22, so a close that
    // trusted it did nothing and leaked the handle.
    rmSync(join(dir, "vault.sqlite"));
    db.close();
    expect(db.isOpen).toBe(false);
  });

  it("migrations are idempotent and versioned per scope", () => {
    expect(db.migrate("core", [M1, M2]).applied).toEqual([1, 2]);
    expect(db.migrate("core", [M1, M2]).applied).toEqual([]);
    expect(db.schemaVersion("core")).toBe(2);
    expect(db.schemaVersion("other")).toBe(0);
    expect(
      db.migrate("other", [{ version: 1, name: "x", up: "CREATE TABLE x (a TEXT) STRICT" }])
        .applied,
    ).toEqual([1]);
    // A later build adds a migration; only that one runs.
    const M3: Migration = { version: 3, name: "idx", up: "CREATE INDEX notes_ts ON notes(ts)" };
    expect(db.migrate("core", [M1, M2, M3]).applied).toEqual([3]);
  });

  it("a failing migration rolls back completely and can be retried", () => {
    const bad: Migration = {
      version: 1,
      name: "bad",
      up: "CREATE TABLE half (a TEXT); THIS IS NOT SQL;",
    };
    expect(() => db.migrate("core", [bad])).toThrow();
    expect(db.schemaVersion("core")).toBe(0);
    expect(db.get("SELECT name FROM sqlite_master WHERE name = 'half'")).toBeUndefined();
  });

  it("fails closed on edited, duplicate, invalid or unknown-newer migrations", () => {
    db.migrate("core", [M1]);
    expect(() =>
      db.migrate("core", [{ ...M1, up: "CREATE TABLE notes (id TEXT) STRICT" }]),
    ).toThrow(/modified/);
    expect(() => db.migrate("core", [M1, M1])).toThrow(/duplicate/);
    expect(() => db.migrate("core", [{ ...M1, version: 0 }])).toThrow(/positive/);
    db.migrate("core", [M1, M2]);
    expect(() => db.migrate("core", [M1])).toThrow(/lacks/);
    expect(() => db.migrate("bad scope;", [M1])).toThrow(/identifier|scope/);
  });

  it("transactions commit, roll back and nest with savepoints", () => {
    db.migrate("core", [M1]);
    db.transaction(() => db.run("INSERT INTO notes (id) VALUES ('a')"));
    expect(() =>
      db.transaction(() => {
        db.run("INSERT INTO notes (id) VALUES ('b')");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    db.transaction(() => {
      db.run("INSERT INTO notes (id) VALUES ('c')");
      expect(() =>
        db.transaction(() => {
          db.run("INSERT INTO notes (id) VALUES ('d')");
          throw new Error("inner");
        }),
      ).toThrow("inner");
    });
    expect(db.all<{ id: string }>("SELECT id FROM notes ORDER BY id").map((r) => r.id)).toEqual([
      "a",
      "c",
    ]);
    expect(() => db.transaction(() => Promise.resolve(1) as unknown as number)).toThrow(
      /synchronous/,
    );
    // The failed async attempt did not leave a transaction open.
    db.transaction(() => db.run("INSERT INTO notes (id) VALUES ('e')"));
  });

  // Node 22's bundled SQLite has no FTS5, so the index cannot be exercised there; the memory
  // package falls back to a scan on exactly those builds.
  it.skipIf(!hasFts5())("FTS5 works and is plaintext (documented limit)", () => {
    db.createFts("memory_fts", ["title", "body"]);
    db.run("INSERT INTO memory_fts (title, body) VALUES (?, ?)", "plans", "the quick brown fox");
    expect(db.all("SELECT title FROM memory_fts WHERE memory_fts MATCH ?", "fox").length).toBe(1);
    expect(() => db.createFts("bad name", ["a"])).toThrow();
    expect(() => db.createFts("ok", [])).toThrow();
  });
});

describe("FieldCipher", () => {
  const ring = () => new KeyRing(Buffer.alloc(32, 5), "d".repeat(32));

  it("round-trips strings and JSON", () => {
    const fc = new FieldCipher(ring(), "business");
    const ref = { table: "people", column: "ssn", rowId: "p1" };
    expect(fc.decryptString(ref, fc.encrypt(ref, "123-45-6789"))).toBe("123-45-6789");
    expect(fc.decryptJson(ref, fc.encryptJson(ref, { a: [1, 2] }))).toEqual({ a: [1, 2] });
  });

  it("row-swap attack: ciphertext copied to another row, column or table does not decrypt", () => {
    const fc = new FieldCipher(ring(), "business");
    db.exec(
      "CREATE TABLE people (id TEXT PRIMARY KEY, ssn BLOB, note BLOB) STRICT; CREATE TABLE other (id TEXT PRIMARY KEY, ssn BLOB) STRICT",
    );
    const put = (id: string, ssn: string) =>
      db.run(
        "INSERT INTO people (id, ssn) VALUES (?, ?)",
        id,
        fc.encrypt({ table: "people", column: "ssn", rowId: id }, ssn),
      );
    put("alice", "111-11-1111");
    put("bob", "222-22-2222");
    // Attacker with file access copies alice's ciphertext over bob's.
    db.run("UPDATE people SET ssn = (SELECT ssn FROM people WHERE id = 'alice') WHERE id = 'bob'");
    const bobCt = db.get<{ ssn: Uint8Array }>("SELECT ssn FROM people WHERE id = 'bob'")!.ssn;
    const bob = { table: "people", column: "ssn", rowId: "bob" };
    const alice = { table: "people", column: "ssn", rowId: "alice" };
    expect(() => fc.decrypt(bob, bobCt)).toThrow();
    expect(
      isVaultError(
        (() => {
          try {
            fc.decrypt(bob, bobCt);
          } catch (e) {
            return e;
          }
        })(),
        "INTEGRITY",
      ),
    ).toBe(true);
    // The same bytes are valid only at their home.
    expect(fc.decryptString(alice, bobCt)).toBe("111-11-1111");
    // Different column, different table.
    expect(() => fc.decrypt({ ...alice, column: "note" }, bobCt)).toThrow();
    expect(() => fc.decrypt({ ...alice, table: "other" }, bobCt)).toThrow();
    // Row ids that merely look similar are different rows.
    expect(() => fc.decrypt({ ...alice, rowId: "alice " }, bobCt)).toThrow();
    expect(() => fc.decrypt({ ...alice, rowId: "alic" }, bobCt)).toThrow();
  });

  it("AAD is unambiguous even when row ids contain dots", () => {
    const fc = new FieldCipher(ring(), "memory");
    const ct = fc.encrypt({ table: "a", column: "b", rowId: "c.d" }, "x");
    expect(() => fc.decrypt({ table: "a", column: "b.c", rowId: "d" }, ct)).toThrow(/bad SQL/);
    expect(() => fc.decrypt({ table: "a", column: "b", rowId: "c" }, ct)).toThrow();
  });

  it("is independent per domain and fails closed when the ring is locked", () => {
    const r = ring();
    const ref = { table: "t", column: "c", rowId: 1 };
    const ct = new FieldCipher(r, "memory").encrypt(ref, "secret");
    expect(() => new FieldCipher(r, "knowledge").decrypt(ref, ct)).toThrow();
    const mem = new FieldCipher(r, "memory");
    expect(mem.decryptString(ref, ct)).toBe("secret");
    r.zeroize();
    expect(() => mem.decrypt(ref, ct)).toThrow(/locked/);
    expect(() => mem.encrypt(ref, "x")).toThrow(/locked/);
  });

  it("detects bit flips and rejects bad identifiers", () => {
    const fc = new FieldCipher(ring(), "memory");
    const ref = { table: "t", column: "c", rowId: "r" };
    const ct = fc.encrypt(ref, "value");
    for (let i = 0; i < ct.length; i++) {
      const t = Buffer.from(ct);
      t[i]! ^= 1;
      expect(() => fc.decrypt(ref, t)).toThrow();
    }
    expect(() => fc.encrypt({ ...ref, table: "t; DROP" }, "x")).toThrow();
    expect(() => fc.encrypt({ ...ref, rowId: "" }, "x")).toThrow();
  });
});
