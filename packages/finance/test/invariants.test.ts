/**
 * Structural guards for two promises the package makes in its README: money is exact (bigint minor
 * units, never a float) and the engine never moves money (it has no way to reach a bank, a
 * network or a disk). They read the source, so a later change that breaks either shows up here
 * even if no behavioural test happens to cover the new code.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatDecimal, parseDecimal } from "../src/index";
import { chartLedger, expectCode, simpleEntry, usd } from "./helpers";

const SRC = join(__dirname, "..", "src");
const files = readdirSync(SRC)
  .filter((f) => f.endsWith(".ts"))
  .sort();

/** Source with comments removed, so a sentence that mentions `fetch` is not a use of it. */
const code = (file: string): string =>
  readFileSync(join(SRC, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("finance source stays pure", () => {
  it("has source files to scan", () => {
    expect(files).toContain("ledger.ts");
    expect(files).toContain("drafts.ts");
  });

  it("imports only zod, @hades/schemas and its own modules", () => {
    for (const f of files) {
      const specs = [...code(f).matchAll(/(?:from|import)\s+["']([^"']+)["']/g)].map((m) => m[1]);
      for (const spec of specs) {
        expect(
          spec !== undefined &&
            (spec.startsWith("./") || spec === "zod" || spec === "@hades/schemas"),
          `${f} imports ${spec}`,
        ).toBe(true);
      }
    }
  });

  it("has no network, file, process, shell or randomness access", () => {
    const banned = [
      /\bfetch\s*\(/,
      /\bXMLHttpRequest\b/,
      /\bWebSocket\b/,
      /\bprocess\./,
      /\bchild_process\b/,
      /\bMath\.random\b/,
      /\bcrypto\.(?:randomUUID|getRandomValues)\b/,
      /\bDate\.now\b/,
      /\beval\s*\(/,
      /\bnew Function\b/,
      /\brequire\s*\(/,
    ];
    for (const f of files) {
      const text = code(f);
      for (const re of banned) expect(re.test(text), `${f} matches ${re}`).toBe(false);
    }
  });

  it("does no floating-point arithmetic on money", () => {
    const banned = [/\bparseFloat\b/, /\.toFixed\s*\(/, /\bMath\.(?:round|floor|ceil|trunc|pow)\b/];
    for (const f of files) {
      const text = code(f);
      for (const re of banned) expect(re.test(text), `${f} matches ${re}`).toBe(false);
    }
  });

  it("uses Number() only for calendar parts and decimal scales, never for an amount", () => {
    // dates.ts parses year, month and day; nothing else may call Number() on a value.
    for (const f of files.filter((n) => n !== "dates.ts")) {
      const uses = [...code(f).matchAll(/\bNumber\s*\(/g)];
      expect(uses.length, `${f} calls Number()`).toBe(0);
    }
  });

  it("the only clock it reads is the injected one", () => {
    for (const f of files.filter((n) => n !== "ledger.ts")) {
      expect(/\bnew Date\s*\(\s*\)/.test(code(f)), `${f} reads the system clock`).toBe(false);
    }
    // ledger.ts reads the system clock in exactly one place: the default when none is injected.
    expect([...code("ledger.ts").matchAll(/new Date\s*\(\s*\)/g)]).toHaveLength(1);
  });
});

describe("money is exact", () => {
  it("refuses a JavaScript number as an amount", () => {
    const l = chartLedger();
    const entry = simpleEntry("e1", "2026-10-01", "bank", "capital", usd(10));
    const asNumber = {
      ...entry,
      lines: entry.lines.map((x) => ({ ...x, amountMinor: 1000 as unknown as bigint })),
    };
    expectCode(() => l.post(asNumber), "INVALID_INPUT");
    expect(l.entries()).toHaveLength(0);
  });

  it("keeps cents exact where a float would drift", () => {
    const l = chartLedger();
    // 0.1 + 0.2 is 0.30000000000000004 as a float; here ten postings of 0.10 and twenty of 0.20 add up.
    for (let n = 0; n < 10; n++) {
      l.post(simpleEntry(`a${n}`, "2026-10-01", "bank", "capital", parseDecimal("0.10", 2)));
    }
    for (let n = 0; n < 20; n++) {
      l.post(simpleEntry(`b${n}`, "2026-10-02", "bank", "capital", parseDecimal("0.20", 2)));
    }
    const bank = l.balance("bank");
    expect(typeof bank).toBe("bigint");
    // 10 x 0.10 + 20 x 0.20 = 1.00 + 4.00
    expect(formatDecimal(bank, 2)).toBe("5.00");
    expect(l.balance("capital")).toBe(bank);
  });
});
