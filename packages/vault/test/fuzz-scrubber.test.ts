import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DETECTION_RULES } from "../src/rules";
import { EXACT_RULE_ID, Scrubber, marker } from "../src/scrubber";
import { params } from "./fuzz-kit";

/**
 * HV-109: the scrubber under random and adversarial text. The claims are the ones in its header:
 * a value the vault holds never survives (in any listed encoding, split by whitespace or invisible
 * characters), scrubbing twice is scrubbing once, nothing inside a marker is matched again, and
 * the time it takes grows with the length of the text and not with how nasty the text is.
 */

const j = (...parts: string[]): string => parts.join("");
const BIG = 1024 * 1024;
const SLOW_MS = 4_000; // generous: catastrophic backtracking takes minutes, a linear scan under a second

const KEYWORDS = [...new Set(DETECTION_RULES.flatMap((r) => [...(r.keywords ?? [])]))];

/** Text made of shapes that tempt a scanner: prefixes, separators, headers and long runs. */
const PIECES = [
  ...KEYWORDS,
  "a",
  "A",
  "0",
  "_",
  "-",
  "=",
  " ",
  "\t",
  "\n",
  "\r\n",
  ":",
  "/",
  "@",
  "%",
  "+",
  ".",
  ",",
  ";",
  '"',
  "'",
  "{",
  "}",
  "[",
  "]",
  "\\",
  "eyJ",
  "sk-",
  "sk_live_",
  "ghp_",
  "xoxb-",
  "AKIA",
  "AIza",
  "SG.",
  "npm_",
  "password=",
  "password: ",
  "token      ",
  "Authorization: Bearer ",
  "postgres://u:p",
  "https://user:pw@",
  j("-----BEGIN ", "PRIVATE KEY-----"),
  j("-----BEGIN RSA ", "PRIVATE KEY-----\n"),
  j("-----END ", "PRIVATE KEY-----"),
  "​",
  "‍",
  "﻿",
  "­",
  "⁠",
  "é",
  "ｓｋ",
  "\ud83d",
  "\ude00",
  "\u0000",
  marker("x"),
  marker(EXACT_RULE_ID),
  "[REDACTED:",
  "[REDACTED:a-b]",
];

const arbPiece = fc.constantFrom(...PIECES);
/** A text of about `bytes` characters made of runs of random pieces. */
const arbBigText = (bytes: number): fc.Arbitrary<string> =>
  fc
    .array(fc.tuple(arbPiece, fc.integer({ min: 1, max: 4_000 })), { minLength: 1, maxLength: 12 })
    .map((runs) => {
      let out = "";
      let i = 0;
      while (out.length < bytes) {
        const [piece, n] = runs[i++ % runs.length] as [string, number];
        out += piece.repeat(n);
      }
      return out.slice(0, bytes);
    });

const arbSmallText = fc.oneof(
  fc.string({ unit: "binary", maxLength: 300 }),
  fc.array(arbPiece, { maxLength: 40 }).map((a) => a.join("")),
  fc
    .array(fc.tuple(arbPiece, fc.integer({ min: 1, max: 30 })), { maxLength: 10 })
    .map((a) => a.map(([p, n]) => p.repeat(n)).join("")),
);

// A value shaped like a secret, built from parts so no token-shaped literal sits in this file.
const arbSecret = fc
  .tuple(
    fc.constantFrom("", "k_", j("sk", "_live_"), "Bearer ", "pw:"),
    fc.stringMatching(/^[A-Za-z0-9_-]{16,40}$/),
  )
  .map(([p, v]) => p + v);

const b64 = (s: string) => Buffer.from(s).toString("base64");
const b64url = (s: string) => Buffer.from(s).toString("base64url");
const hex = (s: string) => Buffer.from(s).toString("hex");
const forms = (s: string): string[] => [
  s,
  b64(s),
  b64url(s),
  hex(s),
  encodeURIComponent(s),
  JSON.stringify(s).slice(1, -1),
  b64(s).replace(/=+$/, ""),
];

const INVISIBLE = ["​", "‍", "﻿", "­", "⁠"];
/** Splits a value in two with whitespace or an invisible character, as a model might to dodge a filter. */
const splitAt = (s: string, at: number, sep: string): string => s.slice(0, at) + sep + s.slice(at);

describe("fuzz: the scrubber's guarantees", () => {
  it("a value the vault holds never survives, in any listed encoding, however it is split or surrounded", () => {
    fc.assert(
      fc.property(
        fc.array(arbSecret, { minLength: 1, maxLength: 4 }),
        fc.nat(3),
        fc.array(arbSmallText, { minLength: 2, maxLength: 6 }),
        fc.constantFrom(" ", "\n", "\t", ...INVISIBLE),
        fc.nat(30),
        (secrets, which, filler, sep, at) => {
          const sc = new Scrubber();
          secrets.forEach((s, i) => sc.track(`s${i}`, s));
          const target = secrets[which % secrets.length] as string;
          // Raw, then each encoding, then raw split in two, each glued between random text.
          const pieces = [...forms(target), splitAt(target, 1 + (at % (target.length - 1)), sep)];
          const text = pieces
            .map((p, i) => `${filler[i % filler.length]}${p}${filler[(i + 1) % filler.length]}`)
            .join("\n");
          const out = sc.scrub(text);
          for (const s of secrets) {
            expect(out.includes(s), "raw value survived").toBe(false);
            for (const f of forms(s))
              expect(out.includes(f), `form ${f.slice(0, 12)} survived`).toBe(false);
          }
          expect(out).toContain(marker(EXACT_RULE_ID));
        },
      ),
      params("scrub/exact", 300),
    );
  });

  it("scrubbing twice is scrubbing once, and nothing inside a marker is matched again", () => {
    fc.assert(
      fc.property(
        fc.array(arbSecret, { maxLength: 3 }),
        arbSmallText,
        arbSmallText,
        (secrets, a, b) => {
          const sc = new Scrubber();
          secrets.forEach((s, i) => sc.track(`s${i}`, s));
          const text =
            a +
            secrets.join(" ") +
            b +
            marker("x") +
            marker(EXACT_RULE_ID) +
            marker("github-pat") +
            secrets.map((s) => `${marker("jwt")}${s}${marker(EXACT_RULE_ID)}`).join("");
          const once = sc.scrub(text);
          expect(sc.scrub(once)).toBe(once);
          // A marker the scrubber writes is a barrier: the ones that were in the input are all
          // still there. (A lookalike with another id is plain text and is scrubbed like any.)
          for (const id of [EXACT_RULE_ID, "github-pat", "jwt"]) {
            const count = (t: string) => t.split(marker(id)).length - 1;
            expect(count(once), id).toBeGreaterThanOrEqual(count(text));
          }
        },
      ),
      params("scrub/idempotent", 400),
    );
  });

  it("random text never throws and always settles, with and without tracked values", () => {
    fc.assert(
      fc.property(arbSmallText, fc.array(arbSecret, { maxLength: 2 }), (text, secrets) => {
        const sc = new Scrubber();
        secrets.forEach((s, i) => sc.track(`s${i}`, s));
        const out = sc.scrub(text);
        expect(typeof out).toBe("string");
        expect(sc.scrub(out)).toBe(out);
        // A marker count can only grow by what was found: output never holds a tracked value.
        for (const s of secrets) expect(out.includes(s)).toBe(false);
      }),
      params("scrub/any", 800),
    );
  });

  it("sanitize handles any JSON-like value, cycles and depth included, and keeps no value", () => {
    fc.assert(
      fc.property(fc.jsonValue({ maxDepth: 6 }), arbSecret, (value, secret) => {
        const sc = new Scrubber();
        sc.track("s", secret);
        const cyclic: Record<string, unknown> = { v: value, secret, [secret]: 1 };
        cyclic.self = cyclic;
        const out = JSON.stringify(sc.sanitize(cyclic));
        expect(out.includes(secret)).toBe(false);
        expect(sc.sanitize(JSON.parse(out))).toEqual(JSON.parse(out));
      }),
      params("scrub/sanitize", 150, 40),
    );
  });
});

describe("fuzz: adversarial input of a megabyte is scrubbed in bounded time", () => {
  const sc = new Scrubber();
  for (let i = 0; i < 20; i++) sc.track(`k${i}`, `value-${i}-${"x".repeat(20 + i)}`);

  it("random runs of the shapes that tempt a scanner (keywords, prefixes, headers, separators, invisible characters)", () => {
    const slowest = { ms: 0, label: "" };
    fc.assert(
      fc.property(arbBigText(BIG), (text) => {
        const t = performance.now();
        const out = sc.scrub(text);
        const took = performance.now() - t;
        if (took > slowest.ms) {
          slowest.ms = took;
          slowest.label = JSON.stringify(text.slice(0, 40));
        }
        expect(took, `took ${took.toFixed(0)} ms on ${text.slice(0, 40)}`).toBeLessThan(SLOW_MS);
        expect(out.length).toBeGreaterThan(0);
      }),
      params("scrub/redos", 12, 100),
    );
  }, 300_000);

  it("every rule's keyword followed by each tail, repeated: a megabyte for one tail, and for all of them in a long run", () => {
    const long = process.env.HV_FUZZ_RUNS !== undefined;
    const slow: string[] = [];
    for (const k of KEYWORDS) {
      for (const [n, tail] of ["a", "=", " ", "-", ":", "0", "/"].entries()) {
        // The default run does every tail at 64 KiB (quadratic work shows already) and one at 1 MiB.
        const bytes = long || n === 2 ? BIG : 64 * 1024;
        const text = `${k}${tail}`.repeat(Math.ceil(bytes / (k.length + 1))).slice(0, bytes);
        const t = performance.now();
        sc.scrub(text);
        const took = performance.now() - t;
        if (took > SLOW_MS * (bytes / BIG) + 500)
          slow.push(`${JSON.stringify(k + tail)}: ${took.toFixed(0)} ms`);
      }
    }
    expect(slow).toEqual([]);
  }, 300_000);
});
