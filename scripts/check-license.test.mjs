import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkLicenses } from "./check-license.mjs";

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "hv-lic-"));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

describe("check-license", () => {
  it("passes a clean tree", () => {
    const root = tree({
      "packages/a/src/index.ts": "// SPDX-License-Identifier: MIT\nexport {};\n",
    });
    expect(checkLicenses({ root })).toEqual([]);
  });

  it("rejects a planted GPL source file", () => {
    const root = tree({
      "packages/a/src/x.ts": "// SPDX-License-Identifier: GPL-3.0-only\nexport {};\n",
    });
    expect(checkLicenses({ root }).join("\n")).toMatch(/copyleft SPDX/);
  });

  it("rejects vendored GPL license text", () => {
    const root = tree({ "third_party/x/LICENSE": "GNU GENERAL PUBLIC LICENSE\nVersion 3" });
    expect(checkLicenses({ root }).join("\n")).toMatch(/copyleft license text/);
  });

  it("requires provenance for vendored code", () => {
    const root = tree({
      "third_party/x/a.ts": "export {};\n",
      "third_party/x/LICENSE": "MIT License",
    });
    expect(checkLicenses({ root }).join("\n")).toMatch(/without ORIGIN.json/);
  });

  it("accepts vendored code with provenance and a permissive license", () => {
    const root = tree({
      "third_party/x/a.ts": "export {};\n",
      "third_party/x/LICENSE": "MIT License",
      "third_party/x/ORIGIN.json": JSON.stringify({
        name: "x",
        url: "https://example.com/x",
        commit: "abc",
        license: "MIT",
        mode: "copy",
      }),
    });
    expect(checkLicenses({ root })).toEqual([]);
  });

  it("requires a permissive license on every pack skill", () => {
    const root = tree({
      "packages/packs/dev/skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nbody",
    });
    expect(checkLicenses({ root }).join("\n")).toMatch(/per-skill "license:"/);
  });

  it("does not flag prose that discusses licenses", () => {
    const root = tree({ "knowledge/x.md": "We reject SPDX-License-Identifier: GPL-3.0 files." });
    expect(checkLicenses({ root })).toEqual([]);
  });
});
