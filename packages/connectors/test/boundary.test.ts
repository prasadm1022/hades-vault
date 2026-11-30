/**
 * HV-096: connectors reach the network only through the egress port. The conformance suite proves
 * it by behaviour (a tripwire on `fetch` and sockets); this test proves the source has no way to
 * do otherwise: no network module, no HTTP client library, no `fetch`, no child process.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(import.meta.dirname, "../src");
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
  );
const sources = walk(SRC).map((file) => ({
  file: relative(SRC, file),
  text: readFileSync(file, "utf8"),
}));
/** The kit under `testing/` builds a tripwire, so it may name `node:net`; nothing else may. */
const production = sources.filter((s) => !s.file.startsWith("testing/"));

const FORBIDDEN: [string, RegExp][] = [
  [
    "a Node network module",
    /from\s+["'](?:node:)?(?:http|https|http2|net|tls|dgram|dns|cluster|worker_threads)["']/,
  ],
  ["child_process", /from\s+["'](?:node:)?child_process["']/],
  [
    "an HTTP client library",
    /from\s+["'](?:undici|axios|node-fetch|got|ws|superagent|ky|request|socks|ssh2|imap|nodemailer)["']/,
  ],
  ["global fetch", /(?<![.\w])fetch\s*\(/],
  ["a browser network API", /\b(?:XMLHttpRequest|WebSocket|EventSource|navigator\.sendBeacon)\b/],
  ["require", /\brequire\s*\(/],
  ["a dynamic import", /(?<![.\w])import\s*\(/],
];

describe("the network boundary of the connectors package", () => {
  it("sees the production sources it is meant to scan", () => {
    const names = production.map((s) => s.file);
    for (const f of ["http.ts", "connector.ts", "reference/http-json.ts", "mail/connectors.ts"])
      expect(names, f).toContain(f);
    expect(production.length).toBeGreaterThan(8);
  });

  for (const [what, re] of FORBIDDEN) {
    it(`no production source uses ${what}`, () => {
      const hits = production.filter((s) => re.test(s.text)).map((s) => s.file);
      expect(hits).toEqual([]);
    });
  }

  it("the only code that builds an egress request is the HTTP client", () => {
    const hits = production.filter((s) => /egress\.fetch\(/.test(s.text)).map((s) => s.file);
    expect(hits).toEqual(["http.ts"]);
  });

  it("production code does not depend on the test kit", () => {
    const hits = production
      .filter((s) => s.file !== "index.ts" && /from\s+["'][./]*\/testing\//.test(s.text))
      .map((s) => s.file);
    expect(hits).toEqual([]);
  });

  it("package.json lists no networking dependency", () => {
    const pkg = JSON.parse(readFileSync(resolve(SRC, "../package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies).sort()).toEqual(["@hades/schemas", "zod"]);
  });
});
