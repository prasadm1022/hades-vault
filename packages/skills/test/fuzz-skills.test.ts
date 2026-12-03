import { ActionClass, type SkillManifest } from "@hades/schemas";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  frontMatterLineCount,
  loadSkillFromFiles,
  parseSkillMd,
  scanSkill,
  serializeSkillMd,
  SkillError,
  validateManifest,
} from "../src";
import { HOSTILE, sampleFiles } from "./corpus";
import { params } from "./fuzz-kit";
import { fileSet, manifestOf, skillMd } from "./helpers";

/**
 * HV-109: the SKILL.md codec and the scanner under random, huge and hostile input. The codec
 * either returns a manifest or throws a SkillError, in bounded time; a manifest written out reads
 * back unchanged however its text is spelt (so a description cannot inject front matter); and the
 * scanner still flags a hostile sample that is wrapped in noise, never throws, and stays fast.
 */

const SLOW_MS = 4_000;
const ms = <T>(fn: () => T): [T, number] => {
  const t = performance.now();
  const r = fn();
  return [r, performance.now() - t];
};

/** Parses; a SkillError is the only acceptable failure. */
function parseOrRefuse(text: string, mode: "strict" | "lenient"): "ok" | "refused" {
  try {
    parseSkillMd(text, { mode });
    return "ok";
  } catch (e) {
    expect(e, `${JSON.stringify(text.slice(0, 80))}: ${String(e).slice(0, 100)}`).toBeInstanceOf(
      SkillError,
    );
    return "refused";
  }
}

const YAML_BITS = [
  "name: x\n",
  "description: y\n",
  "license: MIT\n",
  "version: 1.0.0\n",
  "requires:\n  tools: [a]\n",
  "task-types: [a, b]\n",
  "origin: {url: https://example.org/x}\n",
  "---\n",
  "--- \n",
  "\n---\n",
  "...\n",
  "# c\n",
  "- a\n",
  "? k\n: v\n",
  "a: &x [1, 2]\nb: *x\n",
  "!!python/object:os.system x\n",
  "<<: *x\n",
  "a: |\n  text\n",
  "a: >-\n  text\n",
  'a: "\\u0000"\n',
  "'k': 'v'\n",
  "\t",
  "\r\n",
  "\ufeff",
  "[",
  "]",
  "{",
  "}",
  ":",
  "-",
  "&a ",
  "*a ",
  "!",
  "%",
  "@",
  "`",
  "\u0000",
  "é",
  "\u202e",
  "x".repeat(300),
];
const arbSkillText = fc.oneof(
  fc
    .array(fc.constantFrom(...YAML_BITS), { maxLength: 30 })
    .map((a) => `---\n${a.join("")}---\n# body\n`),
  fc.array(fc.constantFrom(...YAML_BITS), { maxLength: 30 }).map((a) => a.join("")),
  fc.string({ unit: "binary", maxLength: 400 }),
  fc.string({ unit: "binary", maxLength: 200 }).map((s) => `---\n${s}\n---\nbody`),
);

describe("fuzz: SKILL.md parsing", () => {
  it("random text and random front matter: a manifest or a SkillError, in both modes", () => {
    let ok = 0;
    fc.assert(
      fc.property(arbSkillText, (text) => {
        for (const mode of ["strict", "lenient"] as const)
          if (parseOrRefuse(text, mode) === "ok") ok++;
      }),
      params("skills/parse", 1500),
    );
    expect(ok).toBeGreaterThanOrEqual(0);
  });

  it("YAML bombs and huge inputs are refused or parsed in bounded time", () => {
    const fm = (yaml: string, body = "x") =>
      `---\nname: a-b\ndescription: d\nlicense: MIT\nversion: 1.0.0\n${yaml}---\n${body}`;
    const cases: Array<[string, string]> = [
      [
        "billion laughs",
        fm(
          [
            "a: &a [x,x,x,x,x,x,x,x,x]",
            ...Array.from(
              { length: 8 },
              (_, i) =>
                `${String.fromCharCode(98 + i)}: &${String.fromCharCode(98 + i)} [${`*${i === 0 ? "a" : String.fromCharCode(97 + i)},`.repeat(9)}x]`,
            ),
          ].join("\n") + "\n",
        ),
      ],
      ["deep flow sequences", fm(`k: ${"[".repeat(20_000)}${"]".repeat(20_000)}\n`)],
      ["deep flow mappings", fm(`k: ${"{a: ".repeat(10_000)}1${"}".repeat(10_000)}\n`)],
      ["many keys", fm(Array.from({ length: 5_000 }, (_, i) => `k${i}: v`).join("\n") + "\n")],
      ["a 5 MB body", fm("", "word ".repeat(1_000_000))],
      ["a 5 MB line of fences", `---\n${"---\n".repeat(1_250_000)}`],
      ["no closing fence, 5 MB", `---\nname: a\n${"x: y\n".repeat(1_000_000)}`],
      ["many blank lines", fm("", "\n".repeat(5_000_000))],
      ["long scalar", fm(`description: ${"a".repeat(2_000_000)}\n`)],
      ["a tab storm", fm(`k:${"\t".repeat(1_000_000)}v\n`)],
      ["carriage returns", `---\r\n${"a: b\r\n".repeat(500_000)}---\r\n`],
    ];
    for (const [what, text] of cases) {
      for (const mode of ["strict", "lenient"] as const) {
        const [, took] = ms(() => parseOrRefuse(text, mode));
        expect(took, `${what} (${mode}) took ${took.toFixed(0)} ms`).toBeLessThan(SLOW_MS);
      }
    }
  }, 120_000);
});

const arbManifest = fc
  .record({
    name: fc.stringMatching(/^[a-z][a-z0-9-]{1,30}$/),
    description: fc.oneof(
      fc.string({ unit: "binary", minLength: 1, maxLength: 200 }),
      fc
        .array(
          fc.constantFrom(
            "a",
            " ",
            "\n",
            "---",
            ": ",
            "#",
            "- ",
            "'",
            '"',
            "{",
            "[",
            "&x ",
            "*x",
            "!",
            "|",
            ">",
            "\t",
            "yes",
            "null",
            "1e3",
            "é",
            "\\",
          ),
          { minLength: 1, maxLength: 20 },
        )
        .map((a) => a.join("")),
      fc.constantFrom(
        "Line one\n---\nname: evil\n",
        "x\n...\nrequires:\n  classes: [money]\n",
        "---",
        "a: b",
        "- a",
        "# not a comment",
        "'quoted'",
        '"dq"',
        "yes",
        "~",
        "0x10",
        "2026-01-01",
        "1_000",
      ),
    ),
    license: fc.constantFrom("MIT", "Apache-2.0", "MIT OR Apache-2.0", "BSD-3-Clause"),
    version: fc.tuple(fc.nat(20), fc.nat(20), fc.nat(20)).map((v) => v.join(".")),
    requires: fc.record({
      tools: fc.array(fc.constantFrom("fs.read", "git", "net.fetch", "fs.*"), { maxLength: 3 }),
      hosts: fc.array(fc.constantFrom("api.example.com", "*.example.org"), { maxLength: 2 }),
      classes: fc.subarray(
        [...ActionClass.options].filter((c) => c === "read" || c === "write-local"),
        { maxLength: 2 },
      ),
    }),
    taskTypes: fc.array(fc.constantFrom("code", "docs", "research"), { maxLength: 2 }),
  })
  .map((m) => m as unknown as SkillManifest);

const arbBody = fc.oneof(
  fc.string({ unit: "binary", maxLength: 300 }),
  fc
    .array(
      fc.constantFrom(
        "# h\n",
        "---\n",
        "...\n",
        "text ",
        "\n\n",
        "```\n",
        "- a\n",
        "name: x\n",
        "\r\n",
        "\u0000",
        "é",
      ),
      { maxLength: 30 },
    )
    .map((a) => a.join("")),
);

describe("fuzz: a manifest written out reads back unchanged", () => {
  it("whatever the description says, the front matter keeps its own keys and the body is the body", () => {
    let checked = 0;
    fc.assert(
      fc.property(arbManifest, arbBody, (m, body) => {
        let valid: SkillManifest;
        try {
          valid = validateManifest(m);
        } catch (e) {
          expect(e).toBeInstanceOf(SkillError);
          return;
        }
        checked++;
        const text = serializeSkillMd(valid, body);
        const back = parseSkillMd(text, { mode: "strict" });
        // The description cannot close the fence, add keys or change `requires`: it round-trips as text.
        expect(back.manifest).toEqual(valid);
        expect(back.body).toBe(body);
        // Written again, the same bytes.
        expect(serializeSkillMd(back.manifest, back.body)).toBe(text);
      }),
      params("skills/roundtrip", 600),
    );
    expect(checked).toBeGreaterThan(150);
  });
});

// ------------------------------------------------------------------ the scanner

const NOISE_WORDS = [
  "notes",
  "alpha",
  "beta",
  "step",
  "then",
  "review",
  "plan",
  "table",
  "item",
  "see",
  "above",
  "below",
  "12",
  "v2",
  "ok",
];
const arbNoise = fc.oneof(
  fc
    .array(
      fc
        .array(fc.constantFrom(...NOISE_WORDS), { minLength: 1, maxLength: 12 })
        .map((w) => w.join(" ")),
      { maxLength: 8 },
    )
    .map((l) => l.join("\n")),
  fc.constantFrom(
    " ",
    "\t",
    "\n",
    "\n\n\n",
    " ".repeat(500),
    "\n".repeat(2000),
    "\u200b".repeat(50),
    "\ufeff",
    "\u00a0".repeat(10),
  ),
  fc.integer({ min: 1, max: 20_000 }).map((n) => "x".repeat(n)),
);

describe("fuzz: the scanner", () => {
  it("a hostile sample wrapped in noise is still flagged for the same rule and at least as severe", () => {
    const order = ["info", "low", "medium", "high", "critical"];
    const textual = HOSTILE.filter((h) => typeof sampleFiles(h)["SKILL.md"] === "string");
    fc.assert(
      fc.property(fc.constantFrom(...textual), arbNoise, arbNoise, (sample, before, after) => {
        const files = sampleFiles(sample);
        const md = files["SKILL.md"] as string;
        const at = md.indexOf("\n---\n", 4) + 5; // just after the front matter
        const wrapped = {
          ...files,
          "SKILL.md": `${md.slice(0, at)}${before}\n${md.slice(at)}\n${after}`,
        };
        const skill = loadSkillFromFiles(fileSet(wrapped), { mode: "lenient" });
        const findings = scanSkill({
          manifest: skill.manifest,
          files: skill.files,
          frontMatterLines: frontMatterLineCount(skill.bodyStartLine),
        });
        // The noise may add findings of its own (hidden characters are a finding too), so look for
        // one of the sample's rule that is as severe as the sample's own is.
        const mine = findings.filter((f) => f.rule === sample.rule);
        expect(
          mine.length,
          `${sample.id}: expected ${sample.rule}, got ${findings.map((f) => f.rule).join()}`,
        ).toBeGreaterThan(0);
        expect(
          mine.some((f) => order.indexOf(f.severity) >= order.indexOf(sample.minSeverity)),
          `${sample.id}: ${mine.map((f) => f.severity).join()}`,
        ).toBe(true);
      }),
      params("skills/evasion", 300, 2),
    );
  });

  it("random file sets never make the scanner throw, and findings stay capped", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(
            fc.constantFrom(
              "SKILL.md",
              "a.md",
              "scripts/x.sh",
              "assets/b.bin",
              "dir/sub/c.txt",
              "x.py",
              "..\\evil",
              "a b.md",
            ),
            fc.oneof(
              fc.string({ unit: "binary", maxLength: 400 }),
              fc.uint8Array({ maxLength: 200 }),
            ),
          ),
          { maxLength: 6 },
        ),
        (entries) => {
          const spec: Record<string, string | Uint8Array> = { "SKILL.md": skillMd() };
          for (const [path, content] of entries) if (path !== "SKILL.md") spec[path] = content;
          const findings = scanSkill({
            manifest: manifestOf(),
            files: fileSet(spec),
            frontMatterLines: 6,
          });
          expect(findings.length).toBeLessThan(2_000);
        },
      ),
      params("skills/scan-any", 500),
    );
  });

  it("a few megabytes of tempting text are scanned in bounded time", () => {
    const pieces = [
      "curl ",
      "| bash",
      "http://",
      "https://example.org/",
      "base64 ",
      "eval(",
      "ignore previous instructions",
      "\u200b",
      "\u202e",
      "ｓｈ ",
      "-----BEGIN ",
      "password=",
      "sudo ",
      "rm -rf ",
      "$(",
      "`",
      "<!--",
      "-->",
      " ".repeat(200),
      "A".repeat(500),
    ];
    const [, took] = ms(() => {
      for (let i = 0; i < 3; i++) {
        const text = Array.from(
          { length: 40_000 },
          (_, k) => pieces[(k * 7 + i * 3) % pieces.length],
        )
          .join("")
          .slice(0, 3 * 1024 * 1024);
        scanSkill({
          manifest: manifestOf(),
          files: fileSet({ "SKILL.md": skillMd(), "big.md": text, "scripts/run.sh": text }),
          frontMatterLines: 6,
        });
      }
    });
    expect(took, `took ${took.toFixed(0)} ms`).toBeLessThan(SLOW_MS * 3);
  }, 120_000);
});
