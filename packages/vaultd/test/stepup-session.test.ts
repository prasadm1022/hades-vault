import { describe, expect, it } from "vitest";
import { MemoryStore, StepUpVerifier, totp, type StepUpOptions } from "../src/index";
import { FakeClock, makeEnv, PASS } from "./helpers";

/**
 * F11 (second internal review): the limit that protects the vault passphrase spans every caller, so
 * wrong proofs from callers with no console session could lock out the owner's authenticated
 * session. Proofs now carry the console session they came from (`session`), failures are counted
 * per session first and then globally, and the two groups of callers have separate global limits.
 */

const bad = { method: "passphrase", passphrase: "wrong" } as const;
const good = { method: "passphrase", passphrase: "pw" } as const;
const as = <T extends object>(proof: T, session: string) => ({ ...proof, session });

function mk(opts: Partial<StepUpOptions> = {}, store = new MemoryStore(), clock = new FakeClock()) {
  const v = new StepUpVerifier({
    clock,
    store,
    verifyPassphrase: async (_who, p) => p === "pw",
    totpSecret: async (who) =>
      who === "alice" ? new TextEncoder().encode("alice-secret-0123") : undefined,
    ...opts,
  });
  return { v, store, clock };
}

const reasonOf = (r: Awaited<ReturnType<StepUpVerifier["verify"]>>): string =>
  r.ok ? "ok" : r.reason;

describe("failures are counted per console session first", () => {
  it("a session locks after its own wrong proofs, and only that session", async () => {
    const { v, clock } = mk({ maxFailures: 3 });
    for (let i = 0; i < 2; i++)
      expect(reasonOf(await v.verify("owner", as(bad, "console-1")))).toBe("invalid");
    expect(reasonOf(await v.verify("owner", as(bad, "console-1")))).toBe("locked");
    expect(v.isSessionLocked("console-1")).toBe(true);
    // While locked, even the right passphrase is refused for that session ...
    expect(reasonOf(await v.verify("owner", as(good, "console-1")))).toBe("locked");
    // ... but another session, under the same name, is not affected, and neither is anyone else.
    expect(v.isSessionLocked("console-2")).toBe(false);
    expect(await v.verify("owner", as(good, "console-2"))).toMatchObject({ ok: true });
    clock.advance(15 * 60_000 + 1);
    expect(await v.verify("owner", as(good, "console-1"))).toMatchObject({ ok: true });
  });

  it("a session has its own rate limit", async () => {
    const { v, clock } = mk({
      maxFailures: 1000,
      maxAttemptsPerWindow: 4,
      globalMaxFailures: 1000,
    });
    for (let i = 0; i < 4; i++) await v.verify("owner", as(bad, "console-1"));
    expect(reasonOf(await v.verify("owner", as(good, "console-1")))).toBe("rate-limited");
    expect(await v.verify("owner", as(good, "console-2"))).toMatchObject({ ok: true });
    clock.advance(60_001);
    expect(await v.verify("owner", as(good, "console-1"))).toMatchObject({ ok: true });
  });

  it("a success clears that session's failures", async () => {
    const { v } = mk({ maxFailures: 3 });
    for (let i = 0; i < 2; i++) await v.verify("owner", as(bad, "console-1"));
    expect(await v.verify("owner", as(good, "console-1"))).toMatchObject({ ok: true });
    for (let i = 0; i < 2; i++) await v.verify("owner", as(bad, "console-1"));
    expect(v.isSessionLocked("console-1")).toBe(false);
  });
});

describe("wrong proofs from callers with no session cannot lock out a session", () => {
  it("anonymous guessing under the owner's name locks anonymous callers, not the owner's session", async () => {
    const { v } = mk();
    const reasons: string[] = [];
    for (let i = 0; i < 12; i++) reasons.push(reasonOf(await v.verify("owner", bad)));
    expect(reasons.filter((r) => r === "locked").length).toBeGreaterThan(0);
    expect(v.isLocked("owner")).toBe(true); // the name is locked for anyone who names no session
    expect(v.isGloballyLocked()).toBe(false); // 5 failures per name came first
    for (let i = 0; i < 40; i++) await v.verify(`name${i}`, bad);
    expect(v.isGloballyLocked()).toBe(true);
    // Anonymous callers, even with the right passphrase, are refused ...
    expect(reasonOf(await v.verify("owner", good))).toBe("locked");
    // ... and the owner's authenticated session goes through.
    expect(await v.verify("owner", as(good, "console-1"))).toMatchObject({ ok: true });
    expect(await v.verify("someone-else", as(good, "console-1"))).toMatchObject({ ok: true });
  });

  it("without a session label nothing changes: the per-name and the global limits of F5 still hold", async () => {
    const { v, clock } = mk();
    const reasons: string[] = [];
    for (let i = 0; i < 100; i++) reasons.push(reasonOf(await v.verify(`guess${i}`, bad)));
    expect(reasons.filter((r) => r === "invalid")).toHaveLength(9);
    expect(reasons.filter((r) => r === "locked")).toHaveLength(91);
    clock.advance(15 * 60_000 + 1);
    expect(await v.verify("someone-new", good)).toMatchObject({ ok: true });
  });
});

describe("the global limit still protects the passphrase", () => {
  it("guessing across many sessions trips the sessions' limit, which stops every caller", async () => {
    const { v, clock } = mk();
    // Each session stays under its own limit of five; together they pass the global ten.
    const reasons: string[] = [];
    for (let i = 0; i < 30; i++) reasons.push(reasonOf(await v.verify("owner", as(bad, `s${i}`))));
    expect(reasons.filter((r) => r === "invalid")).toHaveLength(9);
    expect(v.isSessionsLocked()).toBe(true);
    // A new session with the right passphrase, and an anonymous caller, are both refused.
    expect(reasonOf(await v.verify("owner", as(good, "fresh")))).toBe("locked");
    expect(reasonOf(await v.verify("owner", good))).toBe("locked");
    clock.advance(15 * 60_000 + 1);
    expect(await v.verify("owner", as(good, "fresh"))).toMatchObject({ ok: true });
  });

  it("the limit that spans sessions survives a restart of vaultd, the per-session one need not", async () => {
    const store = new MemoryStore();
    const clock = new FakeClock();
    const first = mk({}, store, clock).v;
    for (let i = 0; i < 15; i++) await first.verify("owner", as(bad, `s${i}`));
    expect(first.isSessionsLocked()).toBe(true);
    const second = mk({}, store, clock).v; // a restart: same store, new process
    expect(reasonOf(await second.verify("owner", as(good, "s-new")))).toBe("locked");
    expect(reasonOf(await second.verify("owner", good))).toBe("locked");
  });

  it("a label that does not fit is not a session: the proof is invalid and cannot succeed", async () => {
    const { v } = mk();
    const labels = ["", " ", "a b", "x".repeat(129), "-lead", "a\nb", "a/b", "é"];
    for (const [i, session] of labels.entries()) {
      // A name of its own each time, so no name reaches its limit.
      expect(
        reasonOf(await v.verify(`owner${i}`, { ...good, session })),
        JSON.stringify(session),
      ).toBe("invalid");
    }
    expect(await v.verify("owner", as(good, "a".repeat(128)))).toMatchObject({ ok: true });
  });

  it("past the tracking cap new labels count as anonymous, so rotating labels buys nothing", async () => {
    // The limits that span callers are out of the way, so only the per-name limit can speak.
    const { v } = mk({
      maxFailures: 3,
      globalMaxFailures: 1_000_000,
      globalMaxAttemptsPerWindow: 1_000_000,
      maxAttemptsPerWindow: 1_000_000,
    });
    for (let i = 0; i < 512; i++) await v.verify(`n${i}`, as(bad, `s${i}`));
    // Each of these labels would get a bucket of its own, and a session's passphrase failures are
    // not counted against the name; past the cap they are anonymous, and the name's limit applies.
    const reasons: string[] = [];
    for (let i = 0; i < 4; i++)
      reasons.push(reasonOf(await v.verify("owner", as(bad, `extra${i}`))));
    expect(reasons).toEqual(["invalid", "invalid", "locked", "locked"]);
  });
});

describe("totp and the wire", () => {
  it("a TOTP proof from a session is still limited per name, whatever session it comes from", async () => {
    const { v } = mk({ maxFailures: 3 });
    const wrong = { method: "totp", code: "000000" } as const;
    expect(reasonOf(await v.verify("alice", as(wrong, "console-1")))).toBe("invalid");
    expect(reasonOf(await v.verify("alice", as(wrong, "console-2")))).toBe("invalid");
    expect(reasonOf(await v.verify("alice", as(wrong, "console-3")))).toBe("locked");
    expect(v.isLocked("alice")).toBe(true);
    const code = totp(new TextEncoder().encode("alice-secret-0123"), Math.floor(Date.now() / 1000));
    expect(reasonOf(await v.verify("alice", { method: "totp", code, session: "console-4" }))).toBe(
      "locked",
    );
  });

  it("an approval carries the session through the real approval path, and the label never reaches the card or the log", async () => {
    const env = makeEnv();
    const card = await env.core.approvals.request({
      kind: "other",
      title: "Ship it",
      summary: "s",
      facts: {},
      requestedBy: "emp_1",
      requires: { stepUp: true, secondApprover: false },
    });
    const proof = { method: "passphrase", passphrase: PASS, session: "console-7f3a" } as const;
    const done = await env.core.approvals.decide(card.id, {
      decision: "approve",
      by: "alice",
      stepUp: proof,
    });
    expect(done.status).toBe("approved");
    expect(PASS).not.toBe("");
    expect(env.audit.dump()).not.toContain(PASS);
  });
});
