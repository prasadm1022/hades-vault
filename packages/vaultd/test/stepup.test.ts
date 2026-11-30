import { describe, expect, it } from "vitest";
import { constantTimeEqual, hotp, StepUpVerifier, totp, verifyTotp } from "../src/index";
import { FakeClock, PASS } from "./helpers";

const ascii = (s: string): Uint8Array => new TextEncoder().encode(s);
const S1 = ascii("12345678901234567890");
const S256 = ascii("12345678901234567890123456789012");
const S512 = ascii("1234567890123456789012345678901234567890123456789012345678901234");

// RFC 6238 appendix B (8 digits).
const VECTORS: Array<[number, string, string, string]> = [
  [59, "94287082", "46119246", "90693936"],
  [1111111109, "07081804", "68084774", "25091201"],
  [1111111111, "14050471", "67062674", "99943326"],
  [1234567890, "89005924", "91819424", "93441116"],
  [2000000000, "69279037", "90698825", "38618901"],
  [20000000000, "65353130", "77737706", "47863826"],
];

describe("TOTP (RFC 6238)", () => {
  it.each(VECTORS)("vectors at T=%i", (t, sha1, sha256, sha512) => {
    expect(totp(S1, t, { algorithm: "sha1", digits: 8 })).toBe(sha1);
    expect(totp(S256, t, { algorithm: "sha256", digits: 8 })).toBe(sha256);
    expect(totp(S512, t, { algorithm: "sha512", digits: 8 })).toBe(sha512);
    // Six digits are the last six of the eight.
    expect(totp(S1, t, { algorithm: "sha1" })).toBe(sha1.slice(2));
    expect(totp(S256, t, { algorithm: "sha256" })).toBe(sha256.slice(2));
  });

  it("HOTP vectors from RFC 4226", () => {
    const expected = [
      "755224",
      "287082",
      "359152",
      "969429",
      "338314",
      "254676",
      "287922",
      "162583",
      "399871",
      "520489",
    ];
    expected.forEach((e, i) => expect(hotp(S1, BigInt(i))).toBe(e));
  });

  it("accepts the previous, current and next step only", () => {
    const t = 1_000_000_000;
    for (const [off, ok] of [
      [-60, false],
      [-30, true],
      [0, true],
      [30, true],
      [60, false],
    ] as const) {
      expect(verifyTotp(S1, totp(S1, t + off), t) !== undefined).toBe(ok);
    }
  });

  it("rejects wrong lengths and non-digits", () => {
    const t = 59;
    const good = totp(S1, t);
    expect(verifyTotp(S1, good.slice(1), t)).toBeUndefined();
    expect(verifyTotp(S1, `${good}0`, t)).toBeUndefined();
    expect(verifyTotp(S1, "abcdef", t)).toBeUndefined();
    expect(verifyTotp(S1, "", t)).toBeUndefined();
  });

  it("compares in constant time over padded buffers", () => {
    expect(constantTimeEqual("123456", "123456")).toBe(true);
    expect(constantTimeEqual("123456", "123457")).toBe(false);
    expect(constantTimeEqual("123456", "12345")).toBe(false);
    expect(constantTimeEqual("", "")).toBe(true);
    expect(constantTimeEqual("1", "")).toBe(false);
  });
});

const mk = (o: Partial<ConstructorParameters<typeof StepUpVerifier>[0]> = {}) => {
  const clock = new FakeClock(59_000);
  const v = new StepUpVerifier({
    clock,
    verifyPassphrase: async (who, p) => who === "alice" && p === PASS,
    totpSecret: async (who) => (who === "alice" ? S1 : undefined),
    ...o,
  });
  return { clock, v };
};

describe("StepUpVerifier", () => {
  it("accepts the right passphrase for the right subject", async () => {
    const { v } = mk();
    expect(await v.verify("alice", { method: "passphrase", passphrase: PASS })).toEqual({
      ok: true,
    });
    expect(await v.verify("bob", { method: "passphrase", passphrase: PASS })).toEqual({
      ok: false,
      reason: "invalid",
    });
  });

  it("accepts a TOTP code once, then treats the same step as a replay", async () => {
    const { v, clock } = mk();
    const code = totp(S1, 59);
    expect(await v.verify("alice", { method: "totp", code })).toEqual({ ok: true });
    expect(await v.verify("alice", { method: "totp", code })).toEqual({
      ok: false,
      reason: "invalid",
    });
    clock.advance(30_000);
    expect(await v.verify("alice", { method: "totp", code: totp(S1, 89) })).toEqual({ ok: true });
  });

  it("refuses malformed proofs, unknown methods and missing secrets", async () => {
    const { v } = mk();
    for (const proof of [
      undefined,
      null,
      {},
      "passphrase",
      { method: "totp" },
      { method: "totp", code: "12" },
      { method: "sms", code: "123456" },
      { method: "passphrase", passphrase: "" },
      { method: "passphrase", passphrase: "x".repeat(2000) },
    ]) {
      expect((await v.verify("alice", proof)).ok).toBe(false);
    }
    expect((await v.verify("nobody", { method: "totp", code: "123456" })).ok).toBe(false);
    const none = new StepUpVerifier({ clock: new FakeClock() });
    expect((await none.verify("alice", { method: "passphrase", passphrase: PASS })).ok).toBe(false);
    expect((await none.verify("alice", { method: "totp", code: "123456" })).ok).toBe(false);
  });

  it("a throwing verifier fails closed and counts as a failure", async () => {
    const { v } = mk({
      verifyPassphrase: async () => {
        throw new Error("keystore offline");
      },
    });
    expect(await v.verify("alice", { method: "passphrase", passphrase: PASS })).toEqual({
      ok: false,
      reason: "invalid",
    });
  });

  it("locks out after repeated failures, even for the right proof, until the lockout ends", async () => {
    const { v, clock } = mk({ maxFailures: 3, lockoutMs: 60_000 });
    const bad = { method: "passphrase", passphrase: "wrong" } as const;
    const good = { method: "passphrase", passphrase: PASS } as const;
    expect(await v.verify("alice", bad)).toEqual({ ok: false, reason: "invalid" });
    expect(await v.verify("alice", bad)).toEqual({ ok: false, reason: "invalid" });
    expect(await v.verify("alice", bad)).toEqual({ ok: false, reason: "locked" });
    expect(v.isLocked("alice")).toBe(true);
    expect(await v.verify("alice", good)).toEqual({ ok: false, reason: "locked" });
    clock.advance(59_999);
    expect(await v.verify("alice", good)).toEqual({ ok: false, reason: "locked" });
    clock.advance(1);
    expect(await v.verify("alice", good)).toEqual({ ok: true });
    expect(v.isLocked("alice")).toBe(false);
  });

  it("a success resets the failure streak", async () => {
    const { v } = mk({ maxFailures: 3 });
    const bad = { method: "passphrase", passphrase: "wrong" } as const;
    const good = { method: "passphrase", passphrase: PASS } as const;
    await v.verify("alice", bad);
    await v.verify("alice", bad);
    expect((await v.verify("alice", good)).ok).toBe(true);
    await v.verify("alice", bad);
    await v.verify("alice", bad);
    expect(await v.verify("alice", good)).toEqual({ ok: true });
  });

  it("rate limits attempts per window, then recovers", async () => {
    const { v, clock } = mk({ maxAttemptsPerWindow: 3, rateWindowMs: 10_000, maxFailures: 100 });
    const good = { method: "passphrase", passphrase: PASS } as const;
    for (let i = 0; i < 3; i++) expect((await v.verify("alice", good)).ok).toBe(true);
    expect(await v.verify("alice", good)).toEqual({ ok: false, reason: "rate-limited" });
    clock.advance(10_000);
    expect((await v.verify("alice", good)).ok).toBe(true);
  });

  it("subjects are independent", async () => {
    const { v } = mk({ maxFailures: 2 });
    const bad = { method: "passphrase", passphrase: "wrong" } as const;
    await v.verify("alice", bad);
    await v.verify("alice", bad);
    expect(v.isLocked("alice")).toBe(true);
    expect(v.isLocked("bob")).toBe(false);
  });
});
