import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SecretHandle } from "@hades/schemas";
import { AuditLog, subjectLookupSql } from "../src/audit";
import { Db } from "../src/db";
import { isVaultError } from "../src/errors";
import { FieldCipher } from "../src/fields";
import { KeyRing } from "../src/keystore";
import {
  SecretStore,
  normalizeHost,
  normalizeHostPattern,
  type SecretValueSink,
} from "../src/secrets";

let dir: string;
let db: Db;
let ring: KeyRing;
let audit: AuditLog;
let store: SecretStore;
// Assembled at run time so no complete token-shaped literal sits in the source.
const V1 = ["sk", "test", "aaaaaaaaaaaaaaaaaaaa"].join("-");
const V2 = ["gh", "p_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"].join("");
const ctx = { actor: "vaultd:test" };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hv-sec-"));
  db = Db.open(join(dir, "vault.sqlite"));
  ring = new KeyRing(Buffer.alloc(32, 21), "f".repeat(32));
  audit = new AuditLog({ db, keys: ring });
  store = new SecretStore({ db, keys: ring, audit });
});
afterEach(() => {
  if (db.isOpen) db.close();
  rmSync(dir, { recursive: true, force: true });
});

const codeOf = async (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: unknown) => (isVaultError(e) ? e.code : "other"),
  );

describe("secret store", () => {
  it("returns handles and metadata, never values", async () => {
    const m = await store.put(
      "github/token",
      V1,
      { description: "ci", hosts: ["API.github.com"] },
      ctx,
    );
    expect(SecretHandle.safeParse(m.handle).success).toBe(true);
    expect(m).toMatchObject({
      handle: "hv-secret://github/token",
      version: 1,
      hosts: ["api.github.com"],
      description: "ci",
    });
    await store.put("stripe/key", V2, {}, ctx);
    const list = await store.list({}, ctx);
    expect(list.map((x) => x.path)).toEqual(["github/token", "stripe/key"]);
    expect((await store.list({ prefix: "git" }, ctx)).length).toBe(1);
    const meta = await store.getMetadata("hv-secret://stripe/key", ctx);
    for (const out of [m, list, meta]) {
      const text = JSON.stringify(out);
      expect(text).not.toContain(V1);
      expect(text).not.toContain(V2);
      expect(text).not.toMatch(/"value"/);
    }
    expect(await store.getMetadata("nope", ctx)).toBeUndefined();
  });

  it("validates names and values; refuses duplicates", async () => {
    for (const bad of ["", "a//b", "../x", "a/./b", "has space", "a/b/", "hv-secret://"]) {
      expect(await codeOf(store.put(bad, V1))).toBe("INVALID");
    }
    expect(await codeOf(store.put("ok/path", "short"))).toBe("INVALID");
    expect(await codeOf(store.put("ok/path", "x".repeat(40_000)))).toBe("INVALID");
    expect(await codeOf(store.put("x", V1, { hosts: [] }))).toBe("INVALID");
    expect(await codeOf(store.put("x", V1, { hosts: ["*.com"] }))).toBe("INVALID");
    await store.put("dup", V1);
    expect(await codeOf(store.put("dup", V2))).toBe("EXISTS");
    // The bare path and the handle address the same secret.
    expect(await store.resolveForHost("hv-secret://dup", "any.example.com", ctx)).toBe(V1);
    expect(await store.resolveForHost("dup", "any.example.com", ctx)).toBe(V1);
  });

  it("rotation keeps the handle and id, bumps the version, replaces the value", async () => {
    await store.put("svc/key", V1, { hosts: ["api.example.com"] }, ctx);
    const idBefore = db.get<{ id: string }>("SELECT id FROM secrets")!.id;
    const m = await store.rotate("hv-secret://svc/key", V2, ctx);
    expect(m).toMatchObject({
      handle: "hv-secret://svc/key",
      version: 2,
      hosts: ["api.example.com"],
    });
    expect(db.get<{ id: string }>("SELECT id FROM secrets")!.id).toBe(idBefore);
    expect(await store.resolveForHost("svc/key", "api.example.com", ctx)).toBe(V2);
    expect(await codeOf(store.rotate("missing", V2, ctx))).toBe("NOT_FOUND");
    expect(await codeOf(store.rotate("svc/key", "tiny", ctx))).toBe("INVALID");
  });

  it("deletes", async () => {
    await store.put("gone", V1, {}, ctx);
    await store.delete("gone", ctx);
    expect(await codeOf(store.resolveForHost("gone", "a.example.com", ctx))).toBe("NOT_FOUND");
    expect(await codeOf(store.delete("gone", ctx))).toBe("NOT_FOUND");
    expect(db.all("SELECT 1 FROM secrets")).toHaveLength(0);
  });
});

describe("host binding", () => {
  beforeEach(async () => {
    await store.put("bound", V1, { hosts: ["api.example.com", "*.stripe.com"] }, ctx);
  });
  const resolve = (host: string) => store.resolveForHost("bound", host, ctx);

  it("allows exact and wildcard-subdomain hosts, after normalisation", async () => {
    expect(await resolve("api.example.com")).toBe(V1);
    expect(await resolve("API.Example.COM.")).toBe(V1);
    expect(await resolve("files.stripe.com")).toBe(V1);
    expect(await resolve("a.b.stripe.com")).toBe(V1);
  });

  it("denies everything else, including look-alikes and smuggled forms", async () => {
    for (const h of [
      "stripe.com", // wildcard does not cover the apex
      "evil.com",
      "api.example.com.evil.com",
      "evilapi.example.com",
      "notstripe.com",
      "xstripe.com",
      "example.com",
    ]) {
      expect(await codeOf(resolve(h))).toBe("HOST_NOT_ALLOWED");
    }
    for (const h of [
      "evil.com@api.example.com",
      "api.example.com:8443",
      "api.example.com/x",
      "",
      "a b",
      "*.stripe.com",
      "[::1]",
    ]) {
      expect(await codeOf(resolve(h))).toBe("INVALID");
    }
    const e = await resolve("evil.com").catch((x: Error) => x);
    expect((e as Error).message).not.toContain(V1);
  });

  it("unbinding and rebinding take effect; unbound secrets can be refused wholesale", async () => {
    await store.setHosts("bound", null, ctx);
    expect(await resolve("anything.example.org")).toBe(V1);
    await store.setHosts("bound", ["only.example.org"], ctx);
    expect(await codeOf(resolve("anything.example.org"))).toBe("HOST_NOT_ALLOWED");
    expect(await resolve("only.example.org")).toBe(V1);
    expect(await codeOf(store.setHosts("missing", null, ctx))).toBe("NOT_FOUND");

    const strict = new SecretStore({ db, keys: ring, audit, requireHostBinding: true });
    await store.setHosts("bound", null, ctx);
    expect(await codeOf(strict.resolveForHost("bound", "anything.example.org", ctx))).toBe(
      "HOST_NOT_ALLOWED",
    );
  });

  it("normalises hostnames the way an HTTP client would", () => {
    expect(normalizeHost("2130706433")).toBe("127.0.0.1");
    expect(normalizeHost("0x7f.1")).toBe("127.0.0.1");
    expect(normalizeHost("MÜNCHEN.de")).toBe("xn--mnchen-3ya.de");
    expect(normalizeHostPattern("*.Example.COM")).toBe("*.example.com");
  });
});

describe("audit", () => {
  it("records every access and never a value", async () => {
    await store.put("a/one", V1, { hosts: ["h.example.com"] }, ctx);
    await store.put("a/two", V2, {}, ctx);
    await store.rotate("a/one", V2 + "-rotated", ctx);
    await store.list({}, ctx);
    await store.getMetadata("a/one", ctx);
    await store.resolveForHost("a/one", "h.example.com", { ...ctx, purpose: "net.fetch" });
    await store.resolveForHost("a/one", "evil.example.com", ctx).catch(() => undefined);
    await store.resolveForHost("nope", "h.example.com", ctx).catch(() => undefined);
    await store.setHosts("a/two", ["x.example.com"], ctx);
    await store.delete("a/two", ctx);
    await store.put("a/one", V1, {}, ctx).catch(() => undefined);
    const entries = audit.list({ limit: 100 });
    expect(entries.map((e) => [e.action, e.data.outcome ?? e.data.found ?? e.data.count])).toEqual([
      ["secret.create", "created"],
      ["secret.create", "created"],
      ["secret.rotate", "rotated"],
      ["secret.list", 2],
      ["secret.metadata", true],
      ["secret.resolve", "allowed"],
      ["secret.resolve", "denied"],
      ["secret.resolve", "not-found"],
      ["secret.bind", "updated"],
      ["secret.delete", "deleted"],
      ["secret.create", "exists"],
    ]);
    expect(entries.every((e) => e.actor === "vaultd:test")).toBe(true);
    expect(entries[5]).toMatchObject({
      subject: "hv-secret://a/one",
      data: { host: "h.example.com", purpose: "net.fetch", version: 2 },
    });
    const dump = audit.exportJsonl();
    for (const v of [V1, V2, V2 + "-rotated"]) expect(dump).not.toContain(v);
    expect(audit.verifyChain().ok).toBe(true);
  });

  it("never writes a value to disk in the clear (db, wal, anywhere in the vault dir)", async () => {
    await store.put("disk/check", V1, {}, ctx);
    await store.resolveForHost("disk/check", "h.example.com", ctx);
    for (const f of readdirSync(dir)) {
      const bytes = readFileSync(join(dir, f));
      expect(bytes.includes(Buffer.from(V1))).toBe(false);
      expect(bytes.includes(Buffer.from(Buffer.from(V1).toString("base64")))).toBe(false);
    }
  });

  it("fails closed: if the audit write fails, no value is returned and nothing changes", async () => {
    await store.put("fc", V1, {}, ctx);
    const spy = vi.spyOn(audit, "appendSync").mockImplementation(() => {
      throw new Error("disk full");
    });
    await expect(store.resolveForHost("fc", "h.example.com", ctx)).rejects.toThrow("disk full");
    await expect(store.rotate("fc", V2, ctx)).rejects.toThrow("disk full");
    await expect(store.put("fc2", V2, {}, ctx)).rejects.toThrow("disk full");
    spy.mockRestore();
    expect(await store.resolveForHost("fc", "h.example.com", ctx)).toBe(V1); // rotation rolled back
    expect(await store.list({}, ctx)).toHaveLength(1);
  });
});

describe("tampering", () => {
  beforeEach(async () => {
    await store.put("one", V1, { hosts: ["safe.example.com"] }, ctx);
    await store.put("two", V2, {}, ctx);
  });

  it("a payload copied between secrets does not decrypt (cannot steal or widen hosts)", async () => {
    const two = db.get<{ payload: Uint8Array }>("SELECT payload FROM secrets WHERE path = 'two'")!;
    db.run("UPDATE secrets SET payload = ? WHERE path = 'one'", two.payload);
    expect(await codeOf(store.resolveForHost("one", "attacker.example.net", ctx))).toBe(
      "INTEGRITY",
    );
    const e = audit.list({ limit: 100 }).at(-1)!;
    expect(e.data.outcome).toBe("integrity-failure");
  });

  it("renaming a secret row or editing its version is detected", async () => {
    db.run("UPDATE secrets SET path = 'renamed' WHERE path = 'one'");
    expect(await codeOf(store.resolveForHost("renamed", "safe.example.com", ctx))).toBe(
      "INTEGRITY",
    );
    db.run("UPDATE secrets SET path = 'one', version = 9 WHERE path = 'renamed'");
    expect(await codeOf(store.resolveForHost("one", "safe.example.com", ctx))).toBe("INTEGRITY");
  });

  it("any bit flip in the payload is detected", async () => {
    const row = db.get<{ payload: Uint8Array }>("SELECT payload FROM secrets WHERE path = 'one'")!;
    for (const i of [0, 12, row.payload.length - 1]) {
      const t = Buffer.from(row.payload);
      t[i]! ^= 1;
      db.run("UPDATE secrets SET payload = ? WHERE path = 'one'", t);
      expect(await codeOf(store.resolveForHost("one", "safe.example.com", ctx))).toBe("INTEGRITY");
    }
  });

  it("fails closed once the ring is locked", async () => {
    ring.zeroize();
    expect(await codeOf(store.resolveForHost("one", "safe.example.com", ctx))).toBe("LOCKED");
    expect(await codeOf(store.list({}, ctx))).toBe("LOCKED");
  });
});

// F17: with write access to the SQLite file and no key, an older sealed payload copied back over a
// row restored a host binding that setHosts had narrowed. These put the old bytes back with raw
// SQL, the way that attacker would.
describe("rolling back a sealed record (F17)", () => {
  const A = "a.example.com";
  const B = "x.old-partner.example";
  type Snap = {
    id: string;
    path: string;
    payload: Buffer;
    version: number;
    created_at: string;
    rotated_at: string;
  };
  const snap = (path: string): Snap => {
    const r = db.get<Record<string, unknown>>("SELECT * FROM secrets WHERE path = ?", path)!;
    return {
      id: r.id as string,
      path,
      payload: Buffer.from(r.payload as Uint8Array), // a copy: the row is rewritten later
      version: Number(r.version),
      created_at: r.created_at as string,
      rotated_at: r.rotated_at as string,
    };
  };
  const putBackPayload = (s: Snap) =>
    db.run("UPDATE secrets SET payload = ? WHERE path = ?", s.payload, s.path);
  const putBackRow = (s: Snap) =>
    db.run(
      "UPDATE secrets SET payload = ?, version = ? WHERE path = ?",
      s.payload,
      s.version,
      s.path,
    );
  const codeOfSync = (fn: () => unknown) => {
    try {
      fn();
      return "ok";
    } catch (e) {
      return isVaultError(e) ? e.code : "other";
    }
  };
  const noSink = { track: () => undefined, untrack: () => undefined };
  /** Every way to use the row: none may succeed. */
  const expectRefused = async (path: string) => {
    for (const host of [A, B]) {
      expect(await codeOf(store.resolveForHost(path, host, ctx))).toBe("INTEGRITY");
    }
    expect(await codeOf(store.getMetadata(path, ctx))).toBe("INTEGRITY");
    expect(await codeOf(store.list({}, ctx))).toBe("INTEGRITY");
    expect(await codeOf(store.rotate(path, V2, ctx))).toBe("INTEGRITY");
    expect(await codeOf(store.setHosts(path, [B], ctx))).toBe("INTEGRITY");
  };

  it("an older payload put back over a narrowed host binding fails authentication", async () => {
    await store.put("svc/api", V1, { hosts: [A, B] }, ctx);
    const wide = snap("svc/api");
    await store.setHosts("svc/api", [A], ctx);
    expect(await codeOf(store.resolveForHost("svc/api", B, ctx))).toBe("HOST_NOT_ALLOWED");
    const narrow = snap("svc/api");

    putBackPayload(wide); // the version column still says 2
    for (const host of [B, A]) {
      const e = await store.resolveForHost("svc/api", host, ctx).catch((x: unknown) => x);
      expect(isVaultError(e, "INTEGRITY")).toBe(true); // a rejection: the value was not returned
      expect((e as Error).message).not.toContain(V1);
    }
    expect(await codeOf(store.getMetadata("svc/api", ctx))).toBe("INTEGRITY");
    expect(await codeOf(store.list({}, ctx))).toBe("INTEGRITY");
    expect(await codeOf(store.rotate("svc/api", V2, ctx))).toBe("INTEGRITY");
    expect(await codeOf(store.setHosts("svc/api", [B], ctx))).toBe("INTEGRITY");
    const failures = audit
      .list({ limit: 100 })
      .filter((e) => e.action === "secret.resolve" && e.data.outcome === "integrity-failure");
    expect(failures).toHaveLength(2);
    expect(audit.exportJsonl()).not.toContain(V1);

    // Control: the current payload makes the row work again, so the failures above came from
    // the rollback and not from a broken fixture.
    putBackPayload(narrow);
    expect(await store.resolveForHost("svc/api", A, ctx)).toBe(V1);
    expect(await codeOf(store.resolveForHost("svc/api", B, ctx))).toBe("HOST_NOT_ALLOWED");
  });

  it("setHosts bumps the version in the column, the seal and the audit entry; rotatedAt stays", async () => {
    let tick = 0;
    const clocked = new SecretStore({
      db,
      keys: ring,
      audit,
      now: () => new Date(Date.UTC(2026, 0, 1) + tick++ * 1000),
    });
    const made = await clocked.put("svc/bump", V1, { hosts: [A, B] }, ctx);
    expect(made.version).toBe(1);
    const before = snap("svc/bump");

    const bound = await clocked.setHosts("svc/bump", [A], ctx);
    expect(bound).toMatchObject({
      version: 2,
      hosts: [A],
      createdAt: made.createdAt,
      rotatedAt: made.rotatedAt, // the value did not change
    });
    const after = snap("svc/bump");
    expect(after.version).toBe(2);
    expect(after.rotated_at).toBe(before.rotated_at);
    expect(after.payload.equals(before.payload)).toBe(false);
    // The seal says 2 as well: it opens only under the version-2 AAD, and holds version 2.
    const fields = new FieldCipher(ring, "secrets");
    const sealed = fields.decryptJson<Record<string, unknown>>(
      { table: "secrets", column: "payload", rowId: `${after.id}.2` },
      after.payload,
    );
    expect(sealed).toMatchObject({ v: 2, version: 2, hosts: [A], path: "svc/bump" });
    expect(() =>
      fields.decryptJson(
        { table: "secrets", column: "payload", rowId: `${after.id}.1` },
        after.payload,
      ),
    ).toThrow();
    // And the audit entry shows it, with the row id the later checks hang on.
    const entry = audit
      .list({ limit: 100 })
      .filter((e) => e.action === "secret.bind")
      .at(-1)!;
    expect(entry).toMatchObject({
      subject: "hv-secret://svc/bump",
      data: { outcome: "updated", id: after.id, version: 2, hosts: [A] },
    });
    // Clearing the binding is a change too, and a rotation carries on from there.
    expect((await clocked.setHosts("svc/bump", null, ctx)).version).toBe(3);
    const rotated = await clocked.rotate("svc/bump", V2, ctx);
    expect(rotated.version).toBe(4);
    expect(rotated.rotatedAt).not.toBe(made.rotatedAt); // only a rotation moves it
    expect(audit.list({ limit: 100 }).at(-1)).toMatchObject({
      action: "secret.rotate",
      data: { id: after.id, version: 4 },
    });
  });

  it("an older row put back whole, payload and version column together, is refused against the audit log", async () => {
    await store.put("svc/api", V1, { hosts: [A, B] }, ctx);
    const old = snap("svc/api");
    await store.setHosts("svc/api", [A], ctx);

    putBackRow(old);
    // On its own this pair is authentic: it opens under the version-1 AAD and says version 1.
    // Only the audit log, which recorded version 2, can refuse it.
    const fields = new FieldCipher(ring, "secrets");
    expect(
      fields.decryptJson(
        { table: "secrets", column: "payload", rowId: `${old.id}.1` },
        old.payload,
      ),
    ).toMatchObject({ version: 1, hosts: [A, B] });
    await expectRefused("svc/api");
    // A reopen (a second store attaching to the same database) refuses too: the vault would not open.
    expect(codeOfSync(() => new SecretStore({ db, keys: ring, audit }).attachSink(noSink))).toBe(
      "INTEGRITY",
    );
    // Repair stays possible: delete needs no decryption, and the name can be created again.
    await store.delete("svc/api", ctx);
    await store.put("svc/api", V2, { hosts: [A] }, ctx);
    expect(await store.resolveForHost("svc/api", A, ctx)).toBe(V2);
    expect(await codeOf(store.resolveForHost("svc/api", B, ctx))).toBe("HOST_NOT_ALLOWED");
  });

  it("an older value does not come back with its row either", async () => {
    await store.put("svc/key", V1, { hosts: [A] }, ctx);
    const old = snap("svc/key");
    await store.rotate("svc/key", V2, ctx);
    putBackRow(old);
    for (const ask of [
      () => store.resolveForHost("svc/key", A, ctx),
      () => store.getMetadata("svc/key", ctx),
    ]) {
      const e = await ask().catch((x: unknown) => x);
      expect(isVaultError(e, "INTEGRITY")).toBe(true);
      expect((e as Error).message).toMatch(/older than the audit log/);
      expect((e as Error).message).not.toContain(V1);
    }
  });

  it("a deleted secret's row cannot be restored, not even over its replacement", async () => {
    await store.put("svc/api", V1, { hosts: [A, B] }, ctx);
    const gone = snap("svc/api");
    await store.delete("svc/api", ctx);
    await store.put("svc/api", V2, { hosts: [A] }, ctx); // new id, version 1 again
    expect(snap("svc/api").id).not.toBe(gone.id);

    db.run("DELETE FROM secrets WHERE path = 'svc/api'");
    db.run(
      "INSERT INTO secrets (id, path, payload, version, created_at, rotated_at) VALUES (?, ?, ?, ?, ?, ?)",
      gone.id,
      gone.path,
      gone.payload,
      gone.version,
      gone.created_at,
      gone.rotated_at,
    );
    const e = await store.resolveForHost("svc/api", B, ctx).catch((x: unknown) => x);
    expect(isVaultError(e, "INTEGRITY")).toBe(true);
    expect((e as Error).message).toMatch(/after it was deleted/);
  });

  it("a name that is deleted and created again starts at version 1 without tripping on the old entries", async () => {
    await store.put("svc/api", V1, { hosts: [A] }, ctx);
    await store.rotate("svc/api", V2, ctx);
    await store.setHosts("svc/api", [A, B], ctx); // the old secret ends at version 3
    await store.delete("svc/api", ctx);
    const again = await store.put("svc/api", V1 + "-again", { hosts: [B] }, ctx);
    expect(again.version).toBe(1);
    expect(await store.resolveForHost("svc/api", B, ctx)).toBe(V1 + "-again");
    expect((await store.getMetadata("svc/api", ctx))?.version).toBe(1);
    expect((await store.list({}, ctx)).map((m) => m.version)).toEqual([1]);
    new SecretStore({ db, keys: ring, audit }).attachSink(noSink); // a reopen is fine
  });

  it("one secret's history never counts against another's", async () => {
    await store.put("one/a", V1, { hosts: [A] }, ctx);
    await store.put("two/b", V2, { hosts: [A] }, ctx);
    for (let i = 0; i < 3; i++) await store.setHosts("one/a", [A, `h${i}.example.com`], ctx);
    expect((await store.getMetadata("two/b", ctx))?.version).toBe(1);
    expect(await store.resolveForHost("two/b", A, ctx)).toBe(V2);
    expect((await store.list({}, ctx)).map((m) => [m.path, m.version])).toEqual([
      ["one/a", 4],
      ["two/b", 1],
    ]);
  });

  it("flooding the log with failed attempts does not hide the newer version", async () => {
    await store.put("svc/api", V1, { hosts: [A, B] }, ctx);
    const old = snap("svc/api");
    await store.setHosts("svc/api", [A], ctx);
    // More than one page of newer entries for the same subject and action that record no version.
    for (let i = 0; i < 130; i++) await store.put("svc/api", V2, {}, ctx).catch(() => undefined);
    expect(await store.resolveForHost("svc/api", A, ctx)).toBe(V1); // the real row still works
    putBackRow(old);
    await expectRefused("svc/api");
  });

  it("create, rotate, bind, resolve, list, metadata and a reopen all still work", async () => {
    await store.put("flow", V1, { hosts: [A] }, ctx);
    expect(await store.resolveForHost("flow", A, ctx)).toBe(V1);
    expect((await store.setHosts("flow", [A, B], ctx)).version).toBe(2);
    expect(await store.resolveForHost("flow", B, ctx)).toBe(V1);
    const rotated = await store.rotate("flow", V2, ctx);
    expect(rotated).toMatchObject({ version: 3, hosts: [A, B] });
    expect(await store.resolveForHost("flow", B, ctx)).toBe(V2);
    expect((await store.setHosts("flow", null, ctx)).version).toBe(4);
    expect(await store.resolveForHost("flow", "anything.example.org", ctx)).toBe(V2);
    expect((await store.list({}, ctx)).map((m) => [m.path, m.version, m.hosts])).toEqual([
      ["flow", 4, null],
    ]);
    expect((await store.getMetadata("flow", ctx))?.version).toBe(4);
    const tracked: string[] = [];
    new SecretStore({ db, keys: ring, audit }).attachSink({
      track: (_id, v) => tracked.push(v),
      untrack: () => undefined,
    });
    expect(tracked).toEqual([V2]);
    expect(audit.verifyChain().ok).toBe(true);
  });

  it("a payload sealed the old way (format 1, no version in the AAD) is refused, never read", async () => {
    await store.put("old/format", V1, { hosts: [A] }, ctx);
    const row = snap("old/format");
    const fields = new FieldCipher(ring, "secrets");
    const body = { path: "old/format", value: V1, hosts: [A], description: null, version: 1 };
    const sealedV1 = fields.encryptJson(
      { table: "secrets", column: "payload", rowId: row.id },
      { v: 1, ...body },
    );
    db.run("UPDATE secrets SET payload = ? WHERE path = 'old/format'", sealedV1);
    const e = await store.getMetadata("old/format", ctx).catch((x: unknown) => x);
    expect(isVaultError(e, "INTEGRITY")).toBe(true);
    expect((e as Error).message).toMatch(/older build/);
    expect((e as Error).message).not.toContain(V1);
    expect(await codeOf(store.resolveForHost("old/format", A, ctx))).toBe("INTEGRITY");
    expect(codeOfSync(() => new SecretStore({ db, keys: ring, audit }).attachSink(noSink))).toBe(
      "INTEGRITY",
    );
    // Sealed under the new AAD but still labelled format 1: refused for its format.
    const relabelled = fields.encryptJson(
      { table: "secrets", column: "payload", rowId: `${row.id}.1` },
      { v: 1, ...body },
    );
    db.run("UPDATE secrets SET payload = ? WHERE path = 'old/format'", relabelled);
    expect(await codeOf(store.resolveForHost("old/format", A, ctx))).toBe("INTEGRITY");
  });

  it("the audit lookup is an index search, not a scan of the log", () => {
    const plan = db
      .all<{ detail: string }>(
        `EXPLAIN QUERY PLAN ${subjectLookupSql(4)}`,
        "hv-secret://x",
        "secret.create",
        "secret.rotate",
        "secret.bind",
        "secret.delete",
        Number.MAX_SAFE_INTEGER,
      )
      .map((r) => r.detail);
    expect(plan.join("\n")).toMatch(
      /SEARCH audit USING (COVERING )?INDEX audit_subject_action_seq/,
    );
    expect(plan.some((d) => /SCAN audit/.test(d))).toBe(false);
  });

  it("a coordinated rollback of the row AND the audit log is accepted: the older-snapshot limit, caught only by a pinned anchor", async () => {
    await store.put("svc/api", V1, { hosts: [A, B] }, ctx);
    const old = snap("svc/api");
    const oldHead = db.get<Record<string, Uint8Array | number | string>>(
      "SELECT * FROM audit_head",
    )!;
    const oldSeq = audit.count();
    await store.setHosts("svc/api", [A], ctx);
    const anchor = audit.latestAnchor()!; // what an operator would have written down elsewhere
    expect(anchor.seq).toBeGreaterThan(oldSeq);

    // Everything goes back to the snapshot: the secrets row, the entries after it, checkpoints,
    // head. Deleting audit rows needs the guard-rail triggers gone, as for any file-level attacker.
    for (const t of ["audit_no_delete", "audit_checkpoints_no_delete"]) {
      db.exec(`DROP TRIGGER IF EXISTS ${t}`);
    }
    putBackRow(old);
    db.run("DELETE FROM audit WHERE seq > ?", oldSeq);
    db.run("DELETE FROM audit_checkpoints WHERE seq > ?", oldSeq);
    db.run(
      "UPDATE audit_head SET seq = ?, ts = ?, hash = ?, sig = ?",
      oldHead.seq as number,
      oldHead.ts as string,
      oldHead.hash as Uint8Array,
      oldHead.sig as Uint8Array,
    );

    // The file is consistent and older: nothing in it says otherwise, and the narrowing is undone.
    expect(await store.resolveForHost("svc/api", B, ctx)).toBe(V1);
    expect(audit.verifyChain().ok).toBe(true);
    // Against the pinned anchor it shows.
    const r = audit.verifyChain({ anchor });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason).toMatch(/pinned anchor/);
  });
});

describe("value sink (scrubber registry)", () => {
  it("backfills existing values and follows put, rotate and delete", async () => {
    await store.put("pre", V1, {}, ctx);
    const calls: string[] = [];
    const sink: SecretValueSink = {
      track: (id, v) => calls.push(`track:${id.slice(0, 4)}:${v}`),
      untrack: (id) => calls.push(`untrack:${id.slice(0, 4)}`),
    };
    store.attachSink(sink);
    await store.put("post", V2, {}, ctx);
    await store.rotate("post", V2 + "-2", ctx);
    await store.delete("post", ctx);
    expect(calls).toEqual([
      `track:sec_:${V1}`,
      `track:sec_:${V2}`,
      `track:sec_:${V2}-2`,
      "untrack:sec_",
    ]);
  });
});
