import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BlobStore } from "../src/blobs";
import { isVaultError } from "../src/errors";
import { KeyRing } from "../src/keystore";

let dir: string;
let ring: KeyRing;
let store: BlobStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hv-blob-"));
  ring = new KeyRing(Buffer.alloc(32, 3), "c".repeat(32));
  store = new BlobStore(join(dir, "blobs"), ring);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const pathOf = (a: string) => join(dir, "blobs", a.slice(0, 2), a.slice(2));
const integrity = (f: () => unknown) => {
  try {
    f();
    expect.unreachable();
  } catch (e) {
    expect(isVaultError(e, "INTEGRITY")).toBe(true);
  }
};

describe("blob store", () => {
  it("round-trips and dedupes", () => {
    const a = store.put("hello world");
    expect(BlobStore.isAddress(a)).toBe(true);
    expect(store.get(a).toString()).toBe("hello world");
    expect(store.put(Buffer.from("hello world"))).toBe(a);
    expect([...store.list()]).toEqual([a]);
    expect(readFileSync(pathOf(a)).includes(Buffer.from("hello world"))).toBe(false);
  });

  it("addresses are keyed: same content, different vault key, different address", () => {
    const other = new BlobStore(join(dir, "b2"), new KeyRing(Buffer.alloc(32, 4), "c".repeat(32)));
    expect(other.put("hello world")).not.toBe(store.put("hello world"));
    // And the address is not a plain SHA-256 of the content.
    const { createHash } = require("node:crypto") as typeof import("node:crypto");
    expect(store.put("x")).not.toBe(createHash("sha256").update("x").digest("hex"));
  });

  it("detects tampering with any byte, header or truncation", () => {
    const a = store.put("some artifact content");
    const orig = readFileSync(pathOf(a));
    for (let i = 0; i < orig.length; i++) {
      const t = Buffer.from(orig);
      t[i]! ^= 0x01;
      writeFileSync(pathOf(a), t);
      integrity(() => store.get(a));
    }
    writeFileSync(pathOf(a), orig.subarray(0, orig.length - 3));
    integrity(() => store.get(a));
    writeFileSync(pathOf(a), orig);
    expect(store.get(a).toString()).toBe("some artifact content");
  });

  it("detects a blob moved to another address", () => {
    const a = store.put("one");
    const b = store.put("two");
    renameSync(pathOf(a), pathOf(b));
    integrity(() => store.get(b));
  });

  it("rejects bad addresses and reports missing blobs", () => {
    expect(() => store.get("../../etc/passwd")).toThrow(/not a blob address/);
    const e = (() => {
      try {
        store.get("a".repeat(64));
      } catch (x) {
        return x;
      }
    })();
    expect(isVaultError(e, "NOT_FOUND")).toBe(true);
  });

  it("is crash-safe: a crash between temp write and rename leaves no blob, recover cleans up", () => {
    store.hooks.beforeRename = () => {
      throw new Error("simulated crash");
    };
    expect(() => store.put("crashing content")).toThrow(/simulated crash/);
    store.hooks = {};
    const leftovers = readdirSync(join(dir, "blobs")).flatMap((p) =>
      readdirSync(join(dir, "blobs", p)),
    );
    expect(leftovers.length).toBe(1);
    expect(leftovers[0]!.startsWith(".tmp-")).toBe(true);
    expect([...store.list()]).toEqual([]);
    expect(store.recover()).toBe(1);
    const a = store.put("crashing content");
    expect(store.get(a).toString()).toBe("crashing content");
  });

  it("garbage-collects unreferenced blobs and stale temps", () => {
    const keep = store.put("keep me");
    const drop1 = store.put("drop 1");
    const drop2 = store.put("drop 2");
    writeFileSync(join(dir, "blobs", keep.slice(0, 2), ".tmp-stale"), "x");
    const r = store.gc([keep]);
    expect(r.removed.sort()).toEqual([drop1, drop2].sort());
    expect(r.kept).toBe(1);
    expect(r.temps).toBe(1);
    expect(existsSync(pathOf(drop1))).toBe(false);
    expect(store.get(keep).toString()).toBe("keep me");
    expect(() => store.gc(["nope"])).toThrow(/non-address/);
  });

  it("fails closed once the key ring is locked", () => {
    const a = store.put("x");
    ring.zeroize();
    expect(() => store.get(a)).toThrow(/locked/);
    expect(() => store.put("y")).toThrow(/locked/);
  });
});
