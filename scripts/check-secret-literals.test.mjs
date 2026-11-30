import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findSecretLiterals } from "./check-secret-literals.mjs";

const tree = (files) => {
  const root = mkdtempSync(join(tmpdir(), "hv-sec-"));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(root, p, ".."), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  return { root, files: Object.keys(files) };
};

describe("check-secret-literals", () => {
  it("flags a complete token literal", () => {
    const stripe = ["sk", "live", "A".repeat(24)].join("_");
    const t = tree({ "a.ts": `const k = "${stripe}";\n` });
    expect(findSecretLiterals(t)).toEqual([{ file: "a.ts", line: 1, rule: "stripe-key" }]);
  });
  it("accepts values assembled at runtime", () => {
    const t = tree({ "a.ts": 'const k = ["sk", "live", "A".repeat(24)].join("_");\n' });
    expect(findSecretLiterals(t)).toEqual([]);
  });
  it("flags a PEM private key header", () => {
    const t = tree({ "k.txt": `-----BEGIN ${"RSA "}PRIVATE KEY-----\n` });
    expect(findSecretLiterals(t)[0]?.rule).toBe("private-key-block");
  });
});
