import { describe, expect, it } from "vitest";
import { MemoryStore, StepUpVerifier, totp, type StepUpOptions } from "../src/index";
import { FakeClock } from "./helpers";

/**
 * F5 (internal review): lockout and rate limiting were per subject name, so 100 guesses over 100
 * names caused no lockout. The vault passphrase is one secret whatever name is typed beside it:
 * passphrase proofs now also meet one limit across all subjects, and the state is persisted.
 */

const SECRET = new TextEncoder().encode("alice-secret-0123456789");
const bad = { method: "passphrase", passphrase: "wrong" } as const;
const good = { method: "passphrase", passphrase: "pw" } as const;

function mk(opts: Partial<StepUpOptions> = {}, store = new MemoryStore(), clock = new FakeClock()) {
  const v = new StepUpVerifier({
    clock,
    store,
    verifyPassphrase: async (_who, p) => p === "pw",
    totpSecret: async (who) => (who === "alice" ? SECRET : undefined),
    ...opts,
  });
  return { v, store, clock };
}

describe("one limit for the passphrase, whatever name is used", () => {
  it("the reviewer's attack: 100 guesses over 100 names now lock out, and the right one waits too", async () => {
    const { v, clock } = mk();
    const reasons: string[] = [];
    for (let i = 0; i < 100; i++) {
      const r = await v.verify(`guess${i}`, bad);
      reasons.push(r.ok ? "ok" : r.reason);
    }
    expect(reasons.filter((r) => r === "invalid")).toHaveLength(9);
    expect(reasons.filter((r) => r === "locked")).toHaveLength(91);
    expect(v.isGloballyLocked()).toBe(true);
    // The correct passphrase, under a name nobody used, is refused while the lockout lasts.
    expect(await v.verify("someone-new", good)).toEqual({ ok: false, reason: "locked" });
    clock.advance(15 * 60_000 + 1);
    expect(await v.verify("someone-new", good)).toMatchObject({ ok: true });
  });

  it("a rate limit spans names too", async () => {
    const { v, clock } = mk({
      maxFailures: 1000,
      globalMaxFailures: 1000,
      globalMaxAttemptsPerWindow: 5,
    });
    for (let i = 0; i < 5; i++)
      expect(await v.verify(`n${i}`, bad)).toEqual({ ok: false, reason: "invalid" });
    expect(await v.verify("n6", good)).toEqual({ ok: false, reason: "rate-limited" });
    clock.advance(60_001);
    expect(await v.verify("n6", good)).toMatchObject({ ok: true });
  });

  it("a success resets the shared failure streak", async () => {
    const { v } = mk({ globalMaxFailures: 3 });
    for (let i = 0; i < 2; i++) await v.verify(`a${i}`, bad);
    expect(await v.verify("owner", good)).toMatchObject({ ok: true });
    for (let i = 0; i < 2; i++) await v.verify(`b${i}`, bad);
    expect(v.isGloballyLocked()).toBe(false);
  });

  it("does not stop a one-time code: each approver's TOTP secret has its own limit", async () => {
    const { v, clock } = mk({ globalMaxFailures: 3 });
    for (let i = 0; i < 3; i++) await v.verify(`n${i}`, bad);
    expect(v.isGloballyLocked()).toBe(true);
    const code = totp(SECRET, Math.floor(clock.t / 1000));
    expect(await v.verify("alice", { method: "totp", code })).toMatchObject({ ok: true });
  });

  it("a lockout survives a restart of the verifier over the same store", async () => {
    const first = mk({ globalMaxFailures: 3 });
    for (let i = 0; i < 3; i++) await first.v.verify(`n${i}`, bad);
    const again = mk({ globalMaxFailures: 3 }, first.store, first.clock);
    expect(await again.v.verify("fresh", good)).toEqual({ ok: false, reason: "locked" });
    first.clock.advance(15 * 60_000 + 1);
    expect(await mk({}, first.store, first.clock).v.verify("fresh", good)).toMatchObject({
      ok: true,
    });
  });
});
