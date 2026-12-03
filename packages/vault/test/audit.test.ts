import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GENESIS_HASH, canonicalJson, sha256Hex } from "@hades/schemas";
import { AuditLog, subjectLookupSql, verifyAuditJsonl } from "../src/audit";
import { Db } from "../src/db";
import { KeyRing } from "../src/keystore";

let dir: string;
let db: Db;
let ring: KeyRing;
let log: AuditLog;
let tick: number;
const clock = () => new Date(Date.UTC(2026, 0, 1) + tick++ * 1000);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hv-audit-"));
  db = Db.open(join(dir, "vault.sqlite"));
  ring = new KeyRing(Buffer.alloc(32, 11), "e".repeat(32));
  tick = 0;
  log = new AuditLog({ db, keys: ring, checkpointEvery: 5, now: clock });
});
afterEach(() => {
  if (db.isOpen) db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function fill(n: number) {
  for (let i = 1; i <= n; i++) {
    await log.append({
      actor: "vaultd",
      action: "test.event",
      subject: `thing-${i}`,
      data: { i, note: `entry ${i}` },
    });
  }
}
/** Tampering needs the guard-rail triggers gone, as a file-level attacker would do. */
const dropGuards = () => {
  for (const t of [
    "audit_no_update",
    "audit_no_delete",
    "audit_checkpoints_no_update",
    "audit_checkpoints_no_delete",
  ]) {
    db.exec(`DROP TRIGGER IF EXISTS ${t}`);
  }
};
const broken = (at: number, reason?: RegExp) => {
  const r = log.verifyChain();
  expect(r.ok).toBe(false);
  if (!r.ok) {
    expect(r.brokenAt).toBe(at);
    if (reason) expect(r.reason).toMatch(reason);
  }
};

describe("audit chain", () => {
  it("links entries with the specified hash formula, from GENESIS_HASH", async () => {
    await fill(3);
    const es = log.list();
    expect(es.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(es[0]!.prevHash).toBe(GENESIS_HASH);
    expect(es.map((e) => e.subject)).toEqual(["thing-1", "thing-2", "thing-3"]);
    for (const [i, e] of es.entries()) {
      const { seq, ts, actor, action, subject, data, prevHash } = e;
      expect(e.hash).toBe(
        sha256Hex(canonicalJson({ seq, ts, actor, action, subject, data, prevHash })),
      );
      if (i > 0) expect(e.prevHash).toBe(es[i - 1]!.hash);
    }
    const r = log.verifyChain();
    expect(r).toMatchObject({ ok: true, entries: 3 });
  });

  it("an empty log verifies; entries without a subject round-trip", async () => {
    expect(log.verifyChain()).toMatchObject({ ok: true, entries: 0 });
    const e = await log.append({ actor: "a", action: "b" });
    expect(e.subject).toBeUndefined();
    expect(e.data).toEqual({});
    expect(log.get(1)).toEqual(e);
    expect(log.verifyChain().ok).toBe(true);
  });

  it("seals data and hashes at rest", async () => {
    await log.append({ actor: "a", action: "b", data: { needle: "very-secret-needle-value" } });
    const row = db.get<{ data: Uint8Array; hash: Uint8Array; prev_hash: Uint8Array }>(
      "SELECT * FROM audit",
    )!;
    expect(Buffer.from(row.data).includes(Buffer.from("needle"))).toBe(false);
    expect(row.hash.length).not.toBe(64); // not a plaintext hex hash
    expect(Buffer.from(row.hash).toString("latin1")).not.toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(db.all("SELECT * FROM audit_head"))).not.toMatch(/[0-9a-f]{64}/);
  });

  it("serialises concurrent appends", async () => {
    await Promise.all(
      Array.from({ length: 200 }, (_, i) => log.append({ actor: "a", action: "c", data: { i } })),
    );
    expect(log.count()).toBe(200);
    expect(log.list({ limit: 200 }).map((e) => e.seq)).toEqual(
      Array.from({ length: 200 }, (_, i) => i + 1),
    );
    expect(log.verifyChain()).toMatchObject({ ok: true, entries: 200, checkpoints: 40 });
  });

  it("two connections to one file interleave into one valid chain", async () => {
    const db2 = Db.open(join(dir, "vault.sqlite"));
    const log2 = new AuditLog({ db: db2, keys: ring, checkpointEvery: 5, now: clock });
    for (let i = 0; i < 10; i++) await (i % 2 ? log : log2).append({ actor: "a", action: `x${i}` });
    expect(log.verifyChain()).toMatchObject({ ok: true, entries: 10 });
    expect(log2.verifyChain().ok).toBe(true);
    db2.close();
  });

  it("is append-only at the SQL level for code sharing the connection", async () => {
    await fill(5);
    expect(() => db.run("UPDATE audit SET actor = 'x' WHERE seq = 1")).toThrow(/append-only/);
    expect(() => db.run("DELETE FROM audit WHERE seq = 1")).toThrow(/append-only/);
    expect(() => db.run("DELETE FROM audit_checkpoints")).toThrow(/append-only/);
  });

  it("validates input and fails closed when locked", async () => {
    await expect(log.append({ actor: "", action: "x" })).rejects.toThrow(/actor/);
    await expect(log.append({ actor: "a", action: "x", data: { n: 10n } })).rejects.toThrow();
    await expect(
      log.append({ actor: "a", action: "x", data: { big: "x".repeat(70_000) } }),
    ).rejects.toThrow(/too large/);
    expect(log.count()).toBe(0);
    await fill(1);
    ring.zeroize();
    await expect(log.append({ actor: "a", action: "x" })).rejects.toThrow(/locked/);
    expect(() => log.verifyChain()).toThrow(/locked/);
  });

  it("applies the sanitizer before hashing", async () => {
    const l = new AuditLog({
      db,
      keys: ring,
      now: clock,
      sanitize: (v) => JSON.parse(JSON.stringify(v).replaceAll("hunter2hunter2", "[X]")),
    });
    const e = await l.append({
      actor: "a",
      action: "b",
      subject: "s",
      data: { v: "pw=hunter2hunter2" },
    });
    expect(e.data).toEqual({ v: "pw=[X]" });
    expect(l.verifyChain().ok).toBe(true);
  });
});

describe("newestForSubject", () => {
  type Seen = { data: Record<string, unknown> };
  const version = ({ data }: Seen) => (typeof data.version === "number" ? data.version : undefined);
  const add = (action: string, subject: string, data: Record<string, unknown>) =>
    log.append({ actor: "a", action, subject, data });

  it("returns what pick makes of the newest entry it accepts, for that subject and those actions", async () => {
    await add("x.set", "s1", { version: 1 });
    await add("x.set", "s2", { version: 7 });
    await add("x.read", "s1", { version: 9 });
    await add("x.set", "s1", { version: 2 });
    await add("x.set", "s1", { note: "records no version" }); // newest, but pick declines it
    expect(log.newestForSubject("s1", ["x.set"], version)).toBe(2);
    expect(log.newestForSubject("s1", ["x.read"], version)).toBe(9);
    expect(log.newestForSubject("s1", ["x.set", "x.read"], version)).toBe(2);
    expect(log.newestForSubject("s2", ["x.set"], version)).toBe(7);
    expect(log.newestForSubject("s3", ["x.set"], version)).toBeUndefined();
    expect(log.newestForSubject("s1", ["x.other"], version)).toBeUndefined();
    expect(log.newestForSubject("s1", ["x.set"], () => undefined)).toBeUndefined();
    const seen: number[] = [];
    log.newestForSubject("s1", ["x.set"], ({ seq }) => void seen.push(seq));
    expect(seen).toEqual([5, 4, 1]); // newest first, each at most once
  });

  it("looks the subject up the way append stored it, sanitiser included", async () => {
    const l = new AuditLog({
      db,
      keys: ring,
      now: clock,
      sanitize: (v) => JSON.parse(JSON.stringify(v).replaceAll("hunter2hunter2", "[X]")),
    });
    await l.append({ actor: "a", action: "x.set", subject: "ref hunter2hunter2", data: { n: 1 } });
    expect(l.get(1)?.subject).toBe("ref [X]");
    expect(l.newestForSubject("ref hunter2hunter2", ["x.set"], ({ data }) => data.n)).toBe(1);
    expect(l.newestForSubject("ref [X]", ["x.set"], ({ data }) => data.n)).toBe(1);
  });

  it("pages past entries pick declines, however many", async () => {
    await add("x.set", "s1", { version: 3 });
    for (let i = 0; i < 150; i++) await add("x.set", "s1", { note: `failed ${i}` });
    expect(log.newestForSubject("s1", ["x.set"], version)).toBe(3);
  });

  it("is an index search: the log is never scanned", async () => {
    await fill(30);
    const plan = db
      .all<{ detail: string }>(
        `EXPLAIN QUERY PLAN ${subjectLookupSql(2)}`,
        "s",
        "a",
        "b",
        Number.MAX_SAFE_INTEGER,
      )
      .map((r) => r.detail)
      .join("\n");
    expect(plan).toMatch(/SEARCH audit USING (COVERING )?INDEX audit_subject_action_seq/);
    expect(plan).not.toMatch(/SCAN audit/);
  });

  it("validates its input and fails closed: a locked ring, or a data field that does not authenticate", async () => {
    await add("x.set", "s1", { version: 1 });
    expect(() => log.newestForSubject("s1", [], version)).toThrow(/1\.\.16 actions/);
    expect(() =>
      log.newestForSubject(
        "s1",
        Array.from({ length: 17 }, (_, i) => `a${i}`),
        version,
      ),
    ).toThrow(/1\.\.16 actions/);
    expect(() => log.newestForSubject("", ["x.set"], version)).toThrow(/subject/);
    const row = db.get<{ data: Uint8Array }>("SELECT data FROM audit WHERE seq = 1")!;
    const bad = Buffer.from(row.data);
    bad[bad.length - 1]! ^= 1;
    db.exec("DROP TRIGGER IF EXISTS audit_no_update");
    db.run("UPDATE audit SET data = ? WHERE seq = 1", bad);
    expect(() => log.newestForSubject("s1", ["x.set"], version)).toThrow(/authenticat/);
    ring.zeroize();
    expect(() => log.newestForSubject("s1", ["x.set"], version)).toThrow(/locked/);
  });
});

describe("audit tamper matrix", () => {
  beforeEach(async () => {
    await fill(12); // checkpoints at 5 and 10
    dropGuards();
    expect(log.verifyChain()).toMatchObject({ ok: true, entries: 12, checkpoints: 2 });
  });

  it.each([
    ["actor", "mallory"],
    ["action", "other.event"],
    ["subject", "elsewhere"],
    ["ts", "2030-01-01T00:00:00.000Z"],
  ])("detects an edited %s", (col, val) => {
    db.run(`UPDATE audit SET ${col} = ? WHERE seq = 4`, val);
    broken(4, /does not match its hash/);
  });

  it.each(["data", "hash", "prev_hash"])("detects a flipped bit in sealed %s", (col) => {
    const row = db.get<Record<string, Uint8Array>>(`SELECT ${col} AS v FROM audit WHERE seq = 6`)!;
    const t = Buffer.from(row.v!);
    t[t.length - 1]! ^= 1;
    db.run(`UPDATE audit SET ${col} = ? WHERE seq = 6`, t);
    broken(6, /authentication/);
  });

  it("detects a deleted middle entry", () => {
    db.run("DELETE FROM audit WHERE seq = 7");
    broken(7, /missing/);
  });

  it("detects a deleted first entry", () => {
    db.run("DELETE FROM audit WHERE seq = 1");
    broken(1, /missing/);
  });

  it("detects deleted tail entries after the last checkpoint (signed head)", () => {
    db.run("DELETE FROM audit WHERE seq > 10");
    broken(11, /truncated/);
  });

  it("detects truncation below a checkpoint even if the head is also removed", () => {
    db.run("DELETE FROM audit WHERE seq > 7");
    db.run("DELETE FROM audit_head");
    broken(8, /below checkpoint 10/);
  });

  it("detects a missing head when entries exist", () => {
    db.run("DELETE FROM audit_head");
    broken(12, /head record is missing/);
  });

  it("detects reordered entries (seq swapped)", () => {
    db.run("UPDATE audit SET seq = -1 WHERE seq = 3");
    db.run("UPDATE audit SET seq = 3 WHERE seq = 4");
    db.run("UPDATE audit SET seq = 4 WHERE seq = -1");
    broken(3, /authentication/);
  });

  it("detects whole rows swapped between two positions", () => {
    const a = db.get<Record<string, Uint8Array>>(
      "SELECT data, prev_hash, hash FROM audit WHERE seq = 3",
    )!;
    const b = db.get<Record<string, Uint8Array>>(
      "SELECT data, prev_hash, hash FROM audit WHERE seq = 4",
    )!;
    db.run(
      "UPDATE audit SET data = ?, prev_hash = ?, hash = ? WHERE seq = 3",
      b.data!,
      b.prev_hash!,
      b.hash!,
    );
    db.run(
      "UPDATE audit SET data = ?, prev_hash = ?, hash = ? WHERE seq = 4",
      a.data!,
      a.prev_hash!,
      a.hash!,
    );
    broken(3, /authentication/);
  });

  it("detects an inserted forged entry copied from another row", () => {
    const r = db.get<Record<string, unknown>>("SELECT * FROM audit WHERE seq = 3")!;
    db.run(
      "INSERT INTO audit (seq, ts, actor, action, subject, data, prev_hash, hash) VALUES (13, ?, ?, ?, ?, ?, ?, ?)",
      r.ts as string,
      r.actor as string,
      r.action as string,
      r.subject as string,
      r.data as Uint8Array,
      r.prev_hash as Uint8Array,
      r.hash as Uint8Array,
    );
    broken(13, /authentication/);
  });

  it("detects a forged head signature and a tampered checkpoint", () => {
    const h = db.get<{ sig: Uint8Array }>("SELECT sig FROM audit_head")!;
    const t = Buffer.from(h.sig);
    t[0]! ^= 1;
    db.run("UPDATE audit_head SET sig = ?", t);
    broken(12, /head record signature/);
  });

  it("detects a tampered checkpoint signature", () => {
    const c = db.get<{ sig: Uint8Array }>("SELECT sig FROM audit_checkpoints WHERE seq = 5")!;
    const t = Buffer.from(c.sig);
    t[0]! ^= 1;
    db.run("UPDATE audit_checkpoints SET sig = ? WHERE seq = 5", t);
    broken(5, /checkpoint 5 signature/);
  });

  it("detects an older signed head replayed over a longer log", async () => {
    const old = db.get<Record<string, Uint8Array | number | string>>("SELECT * FROM audit_head")!;
    dropGuards();
    // Append two more entries, then restore the old head.
    await log.append({ actor: "a", action: "x" });
    db.run(
      "UPDATE audit_head SET seq = ?, ts = ?, hash = ?, sig = ?",
      old.seq as number,
      old.ts as string,
      old.hash as Uint8Array,
      old.sig as Uint8Array,
    );
    broken(13, /beyond the signed head/);
  });

  it("a different key cannot verify the log", () => {
    const other = new AuditLog({ db, keys: new KeyRing(Buffer.alloc(32, 12), "e".repeat(32)) });
    const r = other.verifyChain();
    expect(r.ok).toBe(false);
  });
});

describe("anchors and export", () => {
  it("pinned anchor catches a consistent rollback; export verifies on its own", async () => {
    await fill(8);
    const anchor = log.latestAnchor()!;
    expect(log.verifyChain({ anchor }).ok).toBe(true);
    await fill(2);
    const text = log.exportJsonl();
    expect(text.split("\n").filter(Boolean)).toHaveLength(10);
    expect(verifyAuditJsonl(text)).toMatchObject({ ok: true, entries: 10 });
    expect(verifyAuditJsonl(text, { anchor }).ok).toBe(true);
    // Edit, reorder, drop and truncate an export.
    const lines = text.split("\n").filter(Boolean);
    expect(
      verifyAuditJsonl(
        [...lines.slice(0, 3), lines[3]!.replace("entry 4", "entry X"), ...lines.slice(4)].join(
          "\n",
        ),
      ),
    ).toMatchObject({ ok: false, brokenAt: 4 });
    expect(verifyAuditJsonl([lines[1], lines[0], ...lines.slice(2)].join("\n"))).toMatchObject({
      ok: false,
      brokenAt: 1,
    });
    expect(verifyAuditJsonl([...lines.slice(0, 4), ...lines.slice(5)].join("\n"))).toMatchObject({
      ok: false,
      brokenAt: 5,
    });
    expect(verifyAuditJsonl(lines.slice(0, 5).join("\n"), { anchor })).toMatchObject({ ok: false });
    expect(verifyAuditJsonl("not json\n")).toMatchObject({ ok: false, brokenAt: 1 });
    expect(verifyAuditJsonl("")).toMatchObject({ ok: true, entries: 0 });
  });

  it("restoring an older consistent snapshot is invisible to the file alone, caught by an anchor", async () => {
    await fill(5);
    const snapHead = db.get<Record<string, Uint8Array | number | string>>(
      "SELECT * FROM audit_head",
    )!;
    await fill(5);
    const anchor = log.latestAnchor()!;
    expect(anchor.seq).toBe(10);
    dropGuards();
    // The attacker rolls entries, checkpoints and head back to the snapshot taken at seq 5.
    db.run("DELETE FROM audit WHERE seq > 5");
    db.run("DELETE FROM audit_checkpoints WHERE seq > 5");
    db.run(
      "UPDATE audit_head SET seq = ?, ts = ?, hash = ?, sig = ?",
      snapHead.seq as number,
      snapHead.ts as string,
      snapHead.hash as Uint8Array,
      snapHead.sig as Uint8Array,
    );
    expect(log.verifyChain()).toMatchObject({ ok: true, entries: 5 }); // documented limit
    const r = log.verifyChain({ anchor });
    expect(r).toMatchObject({ ok: false, brokenAt: 6 });
    expect(r.ok === false && r.reason).toMatch(/pinned anchor/);
  });

  it("a tampered pinned hash is reported", async () => {
    await fill(6);
    const anchor = log.latestAnchor()!;
    const r = log.verifyChain({ anchor: { ...anchor, hash: "f".repeat(64) } });
    expect(r).toMatchObject({ ok: false, brokenAt: 6 });
  });
});
