import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  isSpdxExpression,
  MAX_FRONT_MATTER_BYTES,
  parseSkillMd,
  serializeSkillMd,
  SkillError,
  validateManifest,
} from "../src";
import { manifestOf } from "./helpers";

const FULL = `---
name: pdf-forms
description: Fill in PDF forms from structured data.
license: Apache-2.0
version: 1.2.3
requires:
  tools:
    - fs.read
    - pdf.fill
  hosts:
    - forms.example.com
  classes:
    - read
    - write-local
task-types:
  - form-filling
  - paperwork
origin:
  url: https://github.com/example-org/skills
  commit: abc1234
  license: MIT
---
# PDF forms

Body text.
`;

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof SkillError) return e.code;
    throw e;
  }
  return "no error";
}

describe("SKILL.md codec", () => {
  it("parses every field and maps task-types to taskTypes", () => {
    const { manifest, body, warnings, bodyStartLine } = parseSkillMd(FULL);
    expect(manifest).toEqual({
      name: "pdf-forms",
      description: "Fill in PDF forms from structured data.",
      license: "Apache-2.0",
      version: "1.2.3",
      requires: {
        tools: ["fs.read", "pdf.fill"],
        hosts: ["forms.example.com"],
        classes: ["read", "write-local"],
      },
      taskTypes: ["form-filling", "paperwork"],
      origin: { url: "https://github.com/example-org/skills", commit: "abc1234", license: "MIT" },
    });
    expect(body).toBe("# PDF forms\n\nBody text.\n");
    expect(warnings).toEqual([]);
    // The body starts on the line after the closing fence.
    expect(FULL.split("\n")[bodyStartLine - 1]).toBe("# PDF forms");
  });

  it("fills defaults for the optional sections", () => {
    const { manifest } = parseSkillMd(
      "---\nname: tiny\ndescription: d\nlicense: MIT\nversion: 0.1.0\n---\nbody",
    );
    expect(manifest.requires).toEqual({ tools: [], hosts: [], classes: [] });
    expect(manifest.taskTypes).toEqual([]);
    expect(manifest.origin).toBeUndefined();
  });

  it("round trips: parse then serialize then parse is stable", () => {
    const first = parseSkillMd(FULL);
    const out1 = serializeSkillMd(first.manifest, first.body);
    const second = parseSkillMd(out1);
    expect(second.manifest).toEqual(first.manifest);
    expect(second.body).toBe(first.body);
    expect(serializeSkillMd(second.manifest, second.body)).toBe(out1);
  });

  it("writes keys in a fixed order and omits empty sections", () => {
    const out = serializeSkillMd(manifestOf({ name: "plain" }), "x\n");
    expect(out).toBe(
      "---\nname: plain\ndescription: Demonstrates the skill format for tests.\nlicense: MIT\nversion: 1.0.0\n---\nx\n",
    );
  });

  it("round trips awkward descriptions", () => {
    const awkward = [
      "colon: inside, # hash and 'quotes' and \"double\"",
      "- leading dash",
      "multi\nline\ndescription",
      "  padded  ",
      "yes",
      "123",
      "null",
      "unicode café 会议",
      "{braces} [brackets] |pipe >fold &anchor *star !tag %pct @at `tick`",
    ];
    for (const description of awkward) {
      const m = manifestOf({ description });
      const parsed = parseSkillMd(serializeSkillMd(m, "b\n"));
      expect(parsed.manifest.description).toBe(description);
    }
  });

  it("round trips generated manifests", () => {
    const word = fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/);
    const name = fc
      .array(word, { minLength: 1, maxLength: 4 })
      .map((p) => p.join("-"))
      .filter((n) => n.length <= 64);
    const text = fc
      .stringMatching(/^[A-Za-z0-9 .,:;!?'"#&*{}[\]|>@%`-]{1,200}$/)
      .filter((s) => s.trim().length > 0);
    fc.assert(
      fc.property(
        name,
        text,
        fc.nat(20),
        fc.nat(20),
        fc.nat(20),
        fc.array(word, { maxLength: 3 }),
        fc.array(word, { maxLength: 3 }),
        fc.string({ maxLength: 40 }),
        (n, description, major, minor, patch, tools, taskTypes, body) => {
          const m = manifestOf({
            name: n,
            description,
            version: `${major}.${minor}.${patch}`,
            requires: { tools: [...new Set(tools)], hosts: [], classes: [] },
            taskTypes: [...new Set(taskTypes)],
          });
          const out = serializeSkillMd(m, body);
          const back = parseSkillMd(out);
          expect(back.manifest).toEqual(m);
          expect(back.body).toBe(body);
          expect(serializeSkillMd(back.manifest, back.body)).toBe(out);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("accepts CRLF line endings and a leading byte order mark", () => {
    const crlf = FULL.replace(/\n/g, "\r\n");
    expect(parseSkillMd(crlf).manifest.name).toBe("pdf-forms");
    expect(parseSkillMd("\u{FEFF}" + FULL).manifest.name).toBe("pdf-forms");
  });

  it("handles an empty body and a closing fence at end of file", () => {
    const { body } = parseSkillMd(
      "---\nname: a\ndescription: d\nlicense: MIT\nversion: 1.0.0\n---",
    );
    expect(body).toBe("");
  });

  describe("rejects", () => {
    const fm = (lines: string[]) => `---\n${lines.join("\n")}\n---\nbody\n`;
    const ok = ["name: good-name", "description: d", "license: MIT", "version: 1.0.0"];
    const without = (key: string) => ok.filter((l) => !l.startsWith(key + ":"));

    it("a missing license", () => {
      expect(codeOf(() => parseSkillMd(fm(without("license"))))).toBe("invalid-manifest");
    });

    it("a blank license and a non-SPDX license", () => {
      const withLicense = (l: string) => fm([...without("license"), `license: ${l}`]);
      expect(codeOf(() => parseSkillMd(withLicense('""')))).toBe("invalid-manifest");
      expect(codeOf(() => parseSkillMd(withLicense("'not a license!!'")))).toBe("invalid-manifest");
      expect(codeOf(() => parseSkillMd(withLicense("(MIT OR")))).toBe("invalid-manifest");
    });

    it("a missing or invalid version", () => {
      expect(codeOf(() => parseSkillMd(fm(without("version"))))).toBe("invalid-manifest");
      for (const v of ["1.0", "v1.0.0", "latest", "1", '""']) {
        expect(codeOf(() => parseSkillMd(fm([...without("version"), `version: ${v}`])))).toBe(
          "invalid-manifest",
        );
      }
    });

    it("bad names", () => {
      const bad = [
        "Upper",
        "has space",
        "under_score",
        "-lead",
        "trail-",
        "dou--ble",
        "../escape",
        "a/b",
        "x".repeat(65),
        '""',
        "123 ",
      ];
      for (const n of bad) {
        const text = fm([
          ...without("name"),
          `name: ${n.includes('"') || n.includes(" ") ? JSON.stringify(n) : n}`,
        ]);
        expect(
          codeOf(() => parseSkillMd(text)),
          n,
        ).toBe("invalid-manifest");
      }
      // The boundary is accepted.
      const edge = fm([...without("name"), `name: ${"x".repeat(64)}`]);
      expect(parseSkillMd(edge).manifest.name).toHaveLength(64);
    });

    it("oversized and blank descriptions", () => {
      const desc = (d: string) =>
        fm([...without("description"), `description: ${JSON.stringify(d)}`]);
      expect(codeOf(() => parseSkillMd(desc("x".repeat(1025))))).toBe("invalid-manifest");
      expect(parseSkillMd(desc("x".repeat(1024))).manifest.description).toHaveLength(1024);
      expect(codeOf(() => parseSkillMd(desc("")))).toBe("invalid-manifest");
      expect(codeOf(() => parseSkillMd(desc("   ")))).toBe("invalid-manifest");
    });

    it("an unknown action class", () => {
      const text = fm([...ok, "requires:", "  classes: [launch-missiles]"]);
      expect(codeOf(() => parseSkillMd(text))).toBe("invalid-manifest");
    });

    it("missing, unclosed or non-mapping front matter", () => {
      expect(codeOf(() => parseSkillMd("# no front matter\n"))).toBe("bad-front-matter");
      expect(codeOf(() => parseSkillMd("\n---\nname: a\n---\n"))).toBe("bad-front-matter");
      expect(codeOf(() => parseSkillMd("---\nname: a\ndescription: d\n"))).toBe("bad-front-matter");
      expect(codeOf(() => parseSkillMd("---\n- a\n- b\n---\nbody"))).toBe("bad-front-matter");
      expect(codeOf(() => parseSkillMd("---\n---\nbody"))).toBe("bad-front-matter");
      expect(codeOf(() => parseSkillMd("---\njust a string\n---\nbody"))).toBe("bad-front-matter");
    });

    it("malformed YAML and duplicate keys", () => {
      expect(codeOf(() => parseSkillMd(fm(["name: [unclosed", ...without("name")])))).toBe(
        "bad-front-matter",
      );
      expect(codeOf(() => parseSkillMd(fm([...ok, "name: second"])))).toBe("bad-front-matter");
    });

    it("YAML aliases and anchors", () => {
      const text = fm([
        "name: good-name",
        "description: &d text",
        "license: MIT",
        "version: 1.0.0",
        "origin:",
        "  url: *d",
      ]);
      expect(codeOf(() => parseSkillMd(text))).toBe("bad-front-matter");
    });

    it("front matter that is too large", () => {
      const big = fm([...ok, `# ${"x".repeat(MAX_FRONT_MATTER_BYTES)}`]);
      expect(codeOf(() => parseSkillMd(big))).toBe("bad-front-matter");
    });

    it("unknown keys in strict mode, top level and nested", () => {
      expect(codeOf(() => parseSkillMd(fm([...ok, "allowed-tools: Bash"])))).toBe("unknown-key");
      expect(codeOf(() => parseSkillMd(fm([...ok, "taskTypes: [x]"])))).toBe("unknown-key");
      expect(codeOf(() => parseSkillMd(fm([...ok, "requires:", "  network: all"])))).toBe(
        "unknown-key",
      );
      expect(
        codeOf(() => parseSkillMd(fm([...ok, "origin:", "  url: https://e.com", "  x: 1"]))),
      ).toBe("unknown-key");
    });
  });

  describe("lenient mode (imported skills)", () => {
    it("drops unknown keys with a warning instead of failing", () => {
      const text = `---\nname: imported\ndescription: d\nlicense: MIT\nversion: 1.0.0\nallowed-tools: Bash\nmetadata:\n  a: 1\nrequires:\n  tools: [fs.read]\n  network: all\n---\nbody\n`;
      const { manifest, warnings } = parseSkillMd(text, { mode: "lenient" });
      expect(manifest.name).toBe("imported");
      expect(manifest.requires.tools).toEqual(["fs.read"]);
      expect(warnings).toEqual([
        'unknown key "allowed-tools" ignored',
        'unknown key "metadata" ignored',
        'unknown key "requires.network" ignored',
      ]);
      // The dropped keys are gone from what a writer would emit.
      expect(serializeSkillMd(manifest, "b")).not.toContain("allowed-tools");
    });

    it("still enforces the manifest itself", () => {
      const text = "---\nname: imported\ndescription: d\nversion: 1.0.0\nextra: 1\n---\nbody\n";
      expect(codeOf(() => parseSkillMd(text, { mode: "lenient" }))).toBe("invalid-manifest");
    });
  });

  describe("validateManifest and SPDX", () => {
    it("validates objects the same way", () => {
      expect(validateManifest(manifestOf()).name).toBe("demo-skill");
      expect(codeOf(() => validateManifest({ ...manifestOf(), license: "" }))).toBe(
        "invalid-manifest",
      );
      expect(codeOf(() => validateManifest(null))).toBe("invalid-manifest");
    });

    it("recognises SPDX expressions", () => {
      for (const ok of [
        "MIT",
        "Apache-2.0",
        "MIT OR Apache-2.0",
        "(MIT OR BSD-3-Clause) AND ISC",
        "GPL-2.0-only WITH Classpath-exception-2.0",
        "LicenseRef-Custom-1",
      ]) {
        expect(isSpdxExpression(ok), ok).toBe(true);
      }
      for (const bad of [
        "",
        " ",
        "MIT OR",
        "OR MIT",
        "MIT MIT",
        "(MIT",
        "MIT)",
        "M!T",
        "MIT AND AND ISC",
      ]) {
        expect(isSpdxExpression(bad), bad).toBe(false);
      }
    });
  });
});
