import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SecretHandle } from "@hades/schemas";
import { AuditLog } from "../src/audit";
import { Db } from "../src/db";
import { isVaultError } from "../src/errors";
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
