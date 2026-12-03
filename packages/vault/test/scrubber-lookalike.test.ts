import { describe, expect, it } from "vitest";
import { EXACT_RULE_ID, Scrubber, UNSCRUBBABLE, marker } from "../src/scrubber";

/**
 * Found by the HV-109 fuzzing (`fuzz-scrubber.test.ts`, seed 4242): any text of the shape
 * `[REDACTED:<lower-case letters, digits, hyphens>]` was taken for a marker the scrubber had
 * written, and left alone, so a value the vault holds survived when it was wrapped in one. That is
 * the shape of a hex token, a UUID, a lower-case password, and of the hex or lower-case spelling of
 * any other value. Only markers with an id the scrubber itself writes are barriers now.
 */

const tracking = (...values: string[]): Scrubber => {
  const sc = new Scrubber();
  values.forEach((v, i) => sc.track(`s${i}`, v));
  return sc;
};
const hex = (s: string): string => Buffer.from(s).toString("hex");
const lookalike = (inner: string): string => `[REDACTED:${inner}]`;

describe("a lookalike marker does not carry a value through", () => {
  it("a held value that is itself lower-case letters, digits and hyphens", () => {
    const secret = "9f3a7c1d-5b2e-48a6-b0c1-77aa";
    const sc = tracking(secret);
    for (const wrapped of [
      lookalike(secret),
      `x ${lookalike(secret)} y`,
      lookalike(lookalike(secret)),
    ]) {
      const out = sc.scrub(wrapped);
      expect(out, wrapped).not.toContain(secret);
      expect(sc.scrub(out), "idempotent").toBe(out);
    }
  });

  it("the hex spelling of any held value, whole or in part of a longer run", () => {
    // Hex is always lower-case letters and digits, so it fits the marker shape whatever the value is.
    const secret = "Ab0_-Qz9PassPhrase!";
    const sc = tracking(secret);
    const hexForm = hex(secret);
    expect(hexForm).toMatch(/^[0-9a-f]+$/);
    const out = sc.scrub(`${lookalike(hexForm)} ${lookalike(`0${hexForm}`)}`);
    expect(out).not.toContain(hexForm);
    expect(sc.scrub(out)).toBe(out);
  });

  it("a shape rule's hit inside a lookalike is still redacted", () => {
    // Not a held value: a token the shape rules know. The wrapper does not hide it either.
    const sc = new Scrubber();
    const token = ["gh", "p_", "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8"].join("");
    const out = sc.scrub(lookalike(token.toLowerCase()));
    expect(out).not.toContain(token.toLowerCase());
  });
});

describe("the markers the scrubber writes are still barriers", () => {
  it("rule ids, the exact-match id and the fail-closed ids pass through unchanged", () => {
    const sc = tracking("some-held-value-1234567");
    for (const m of [
      marker("github-pat"),
      marker("jwt"),
      marker(EXACT_RULE_ID),
      marker("too-deep"),
      UNSCRUBBABLE,
    ]) {
      expect(sc.scrub(m)).toBe(m);
      expect(sc.scrub(`a ${m} b ${m}`)).toBe(`a ${m} b ${m}`);
    }
  });

  it("a held value that is spelt like a real marker cannot corrupt one", () => {
    const sc = tracking(marker(EXACT_RULE_ID));
    expect(sc.scrub(`x ${marker(EXACT_RULE_ID)} y`)).toBe(`x ${marker(EXACT_RULE_ID)} y`);
  });

  it("scrubbing output that holds both kinds settles at once", () => {
    const secret = "deadbeef-0123-4567-89ab-cdef0123";
    const sc = tracking(secret);
    const out = sc.scrub(`${marker("jwt")} ${lookalike(secret)} ${marker("github-pat")}`);
    expect(out).toContain(marker("jwt"));
    expect(out).toContain(marker("github-pat"));
    expect(out).not.toContain(secret);
    expect(sc.scrub(out)).toBe(out);
  });
});
