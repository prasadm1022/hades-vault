import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  collectDependencies,
  collectVendored,
  formatNotices,
  generate,
  licenseOf,
  projectUrl,
} from "./third-party-notices.mjs";

const made = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "hv-notices-"));
  made.push(root);
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, typeof content === "string" ? content : JSON.stringify(content));
  }
  return root;
}

const dep = (over = {}) => ({
  name: "zod",
  version: "4.6.7",
  license: "MIT",
  url: "https://github.com/colinhacks/zod",
  usedBy: ["@hades/schemas", "root"],
  licenseFiles: [{ file: "LICENSE", text: "MIT License\n\nCopyright (c) Example" }],
  ...over,
});

describe("formatNotices", () => {
  const text = formatNotices({
    production: [dep()],
    development: [dep({ name: "vitest", version: "5.1.2", url: "", licenseFiles: [] })],
    vendored: [],
  });

  it("states the project license, the policy and an empty vendored section", () => {
    expect(text.startsWith("# Third-party notices\n")).toBe(true);
    expect(text).toContain("hades-vault is MIT licensed");
    expect(text).toContain("## Policy");
    expect(text).toMatch(/## Vendored and adapted code\n\nNone\. No code from another project/);
  });

  it("lists a production dependency with its version, license, project and license text", () => {
    expect(text).toContain("### zod 4.6.7");
    expect(text).toContain("- License: MIT");
    expect(text).toContain("- Project: <https://github.com/colinhacks/zod>");
    expect(text).toContain("- Declared by: `@hades/schemas`, `root`");
    expect(text).toContain("```text\nMIT License\n\nCopyright (c) Example\n```");
  });

  it("lists a development dependency in one line without its license text", () => {
    expect(text).toContain("- `vitest` 5.1.2: MIT");
    expect(text).not.toContain("### vitest");
  });

  it("is deterministic, has no timestamp and ends with exactly one newline", () => {
    const again = formatNotices({
      production: [dep()],
      development: [dep({ name: "vitest", version: "5.1.2", url: "", licenseFiles: [] })],
      vendored: [],
    });
    expect(again).toBe(text);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(text.endsWith("\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
    expect(text).not.toMatch(/\n{3,}/);
  });

  it("lists vendored code with provenance and the upstream license", () => {
    const out = formatNotices({
      vendored: [
        {
          dir: "third_party/slug",
          name: "slug",
          url: "https://example.org/slug",
          commit: "0123456789abcdef0123456789abcdef01234567",
          license: "Apache-2.0",
          mode: "copy",
          paths: ["src/slug.ts"],
          localPaths: [],
          copiedAt: "2026-12-01",
          changes: "none",
          notes: "",
          licenseFiles: [{ file: "LICENSE", text: "Apache License text" }],
        },
      ],
    });
    expect(out).toContain("### slug");
    expect(out).toContain("- License: Apache-2.0");
    expect(out).toContain("- Commit: `0123456789abcdef0123456789abcdef01234567`");
    expect(out).toContain("- Location: `third_party/slug`");
    expect(out).toContain("- Upstream paths: `src/slug.ts`");
    expect(out).toContain("Apache License text");
    expect(out).not.toContain("None. No code from another project");
  });

  it("uses a fence that license text cannot close", () => {
    const out = formatNotices({
      production: [dep({ licenseFiles: [{ file: "LICENSE", text: "before\n```\nafter" }] })],
    });
    expect(out).toContain("````text\nbefore\n```\nafter\n````");
  });

  it("says plainly when a package has no license file", () => {
    const out = formatNotices({ production: [dep({ licenseFiles: [] })] });
    expect(out).toContain("No license file was found in the installed package.");
  });
});

describe("licenseOf and projectUrl", () => {
  it("reads string, object and legacy license fields; UNKNOWN when absent", () => {
    expect(licenseOf({ license: "ISC" })).toBe("ISC");
    expect(licenseOf({ license: { type: "MIT" } })).toBe("MIT");
    expect(licenseOf({ licenses: [{ type: "MIT" }, { type: "Apache-2.0" }] })).toBe(
      "MIT OR Apache-2.0",
    );
    expect(licenseOf({})).toBe("UNKNOWN");
    expect(licenseOf({ license: "  " })).toBe("UNKNOWN");
  });

  it("normalises repository URLs and refuses anything that is not http(s)", () => {
    expect(projectUrl({ repository: { url: "git+https://github.com/a/b.git" } })).toBe(
      "https://github.com/a/b",
    );
    expect(projectUrl({ repository: "github:a/b" })).toBe("https://github.com/a/b");
    expect(projectUrl({ homepage: "https://example.org/x" })).toBe("https://example.org/x");
    expect(projectUrl({ homepage: "javascript:alert(1)" })).toBe("");
    expect(projectUrl({})).toBe("");
  });
});

describe("collectDependencies", () => {
  const root = tree({
    "package.json": {
      name: "root",
      workspaces: ["packages/*"],
      dependencies: { zod: "^4" },
      devDependencies: { vitest: "^5", yaml: "^2" },
    },
    "packages/a/package.json": {
      name: "@hades/a",
      dependencies: { yaml: "^2", "@hades/b": "*", missing: "^1" },
    },
    "packages/b/package.json": { name: "@hades/b" },
    "node_modules/zod/package.json": { name: "zod", version: "4.6.7", license: "MIT" },
    "node_modules/zod/LICENSE": "MIT License\r\n\r\nCopyright (c) Example   \r\n",
    "node_modules/vitest/package.json": { name: "vitest", version: "5.1.2", license: "MIT" },
    "node_modules/yaml/package.json": {
      name: "yaml",
      version: "2.9.1",
      licenses: [{ type: "ISC" }],
    },
    "node_modules/yaml/LICENSE.md": "ISC text",
  });
  const { production, development } = collectDependencies(root);

  it("splits production from development and sorts by name", () => {
    expect(production.map((d) => d.name)).toEqual(["missing", "yaml", "zod"]);
    expect(development.map((d) => d.name)).toEqual(["vitest"]);
  });

  it("a package that is a production dependency anywhere is not listed as development", () => {
    expect(development.some((d) => d.name === "yaml")).toBe(false);
    expect(production.find((d) => d.name === "yaml")?.usedBy).toEqual(["@hades/a", "root"]);
  });

  it("skips the project's own @hades packages", () => {
    expect([...production, ...development].some((d) => d.name.startsWith("@hades/"))).toBe(false);
  });

  it("reads version, license and normalised license text from node_modules", () => {
    const zod = production.find((d) => d.name === "zod");
    expect(zod).toMatchObject({ version: "4.6.7", license: "MIT" });
    expect(zod?.licenseFiles).toEqual([
      { file: "LICENSE", text: "MIT License\n\nCopyright (c) Example" },
    ]);
    expect(production.find((d) => d.name === "yaml")?.license).toBe("ISC");
  });

  it("marks a dependency that is not installed with a null version", () => {
    expect(production.find((d) => d.name === "missing")?.version).toBeNull();
  });

  it("generate refuses to write while a dependency is not installed", () => {
    expect(() => generate(root)).toThrow(/not installed: missing/);
  });

  it("generate refuses a production dependency that declares no license", () => {
    const bare = tree({
      "package.json": { name: "root", dependencies: { odd: "^1" } },
      "node_modules/odd/package.json": { name: "odd", version: "1.0.0" },
    });
    expect(() => generate(bare)).toThrow(/no license declared by: odd/);
  });

  it("generate writes a complete file for a clean tree", () => {
    const clean = tree({
      "package.json": { name: "root", dependencies: { zod: "^4" } },
      "node_modules/zod/package.json": { name: "zod", version: "4.6.7", license: "MIT" },
      "node_modules/zod/LICENSE": "MIT License",
    });
    const text = generate(clean);
    expect(text).toContain("### zod 4.6.7");
    expect(text).toContain("None. No code from another project");
  });
});

describe("collectVendored", () => {
  it("is empty when there is no third_party directory", () => {
    expect(collectVendored(tree({ "package.json": { name: "root" } }))).toEqual([]);
  });

  it("reads ORIGIN.json at the root and inside a package, with the upstream license", () => {
    const root = tree({
      "package.json": { name: "root", workspaces: ["packages/*"] },
      "packages/a/package.json": { name: "@hades/a" },
      "third_party/slug/ORIGIN.json": {
        name: "slug",
        url: "https://example.org/slug",
        commit: "abc",
        license: "MIT",
        mode: "copy",
        paths: ["a.ts"],
      },
      "third_party/slug/LICENSE": "MIT text",
      "packages/a/third_party/lib/ORIGIN.json": { name: "lib", license: "ISC", mode: "adapt" },
    });
    const v = collectVendored(root);
    expect(v.map((x) => x.dir)).toEqual(["packages/a/third_party/lib", "third_party/slug"]);
    expect(v[1]).toMatchObject({ name: "slug", license: "MIT", mode: "copy", paths: ["a.ts"] });
    expect(v[1].licenseFiles).toEqual([{ file: "LICENSE", text: "MIT text" }]);
    expect(v[0].licenseFiles).toEqual([]);
  });

  it("fails closed on an ORIGIN.json that is not JSON", () => {
    const root = tree({ "third_party/x/ORIGIN.json": "{ nope" });
    expect(() => collectVendored(root)).toThrow(/third_party\/x\/ORIGIN\.json: invalid JSON/);
  });
});
