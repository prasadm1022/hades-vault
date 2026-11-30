import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import { VaultClient } from "../src/index";

/**
 * HV-026: "the runtime process holds no key material". The runtime loads the client module, so
 * the client must reach no code that makes, stores or checks keys, and no stored state. This
 * walks its import graph, and checks the package index never loads the vault on import.
 */

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../src");

function stripComments(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** Value imports and re-exports (`import type` and `export type` are erased and do not count). */
function imports(file: string): string[] {
  const src = stripComments(readFileSync(file, "utf8"));
  const out: string[] = [];
  const re = /\b(import|export)\s+(type\s+)?(?:[^;'"]*?\s+from\s+)?["']([^"']+)["']/g;
  for (const m of src.matchAll(re)) if (!m[2]) out.push(m[3] as string);
  return out;
}

function graph(entry: string): { files: Set<string>; external: Set<string> } {
  const files = new Set<string>();
  const external = new Set<string>();
  const visit = (file: string): void => {
    if (files.has(file)) return;
    files.add(file);
    for (const spec of imports(file)) {
      if (spec.startsWith(".")) visit(`${resolve(dirname(file), spec)}.ts`);
      else external.add(spec);
    }
  };
  visit(entry);
  return { files, external };
}

describe("the runtime-side client", () => {
  const g = graph(join(SRC, "api/client.ts"));

  it("reaches only the protocol and the error classes", () => {
    expect([...g.files].map((f) => f.slice(SRC.length + 1)).sort()).toEqual([
      "api/client.ts",
      "api/protocol.ts",
      "errors.ts",
    ]);
  });

  it("imports only http, zod and the shared schemas: no crypto, no storage, no vault", () => {
    expect([...g.external].sort()).toEqual(["@hades/schemas", "node:http", "zod"]);
  });

  it("holds an endpoint and nothing like a key", () => {
    const c = new VaultClient({ kind: "tcp", host: "127.0.0.1", port: 1, secret: "s".repeat(40) });
    const seen: unknown[] = [];
    const walk = (v: unknown, depth = 0): void => {
      if (depth > 4 || v === null || typeof v !== "object") return;
      seen.push(v);
      for (const x of Object.values(v)) walk(x, depth + 1);
    };
    walk(c);
    for (const v of seen) {
      expect(v instanceof KeyObject).toBe(false);
      expect(v instanceof Uint8Array).toBe(false);
    }
    c.close();
  });
});

describe("the package index", () => {
  it("never loads @hades/vault when it is imported (only startVaultd and the verifier do, lazily)", () => {
    // Everything reachable from index.ts by a value import. main.ts, the process entry, is
    // not exported and may import the vault directly.
    const g = graph(join(SRC, "index.ts"));
    expect(g.files.size).toBeGreaterThan(20);
    expect([...g.files].some((f) => f.endsWith("main.ts"))).toBe(false);
    expect(g.external.has("@hades/vault")).toBe(false);
    expect(g.external.has("node:sqlite")).toBe(false);
  });
});
