/** HV-038: the failure-loop guard and tool pruning, as units. The loop's use of them is in agent.test.ts. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ToolSpec } from "@hades/schemas";
import { FailureGuard, pruneTools } from "../src/index";

const call = (tool: string, args: unknown = {}) => ({ tool, args });
const err = { ok: false, kind: "error" } as const;
const denied = { ok: false, kind: "denied" } as const;
const good = { ok: true } as const;

describe("FailureGuard: identical failures", () => {
  it("trips on the third identical failure by default, and not before", () => {
    const g = new FailureGuard();
    expect(g.record(call("git", { subcommand: "push" }), err)).toBeUndefined();
    expect(g.record(call("git", { subcommand: "push" }), err)).toBeUndefined();
    expect(g.record(call("git", { subcommand: "push" }), err)).toEqual({
      reason: "identical-failures",
      tool: "git",
      failures: 3,
    });
  });

  it("counts the same tool with different arguments separately", () => {
    const g = new FailureGuard();
    for (let i = 0; i < 10; i++)
      expect(g.record(call("fs.read", { path: `f${i}` }), err)).toBeUndefined();
  });

  it("treats the same arguments as the same call whatever their key order", () => {
    const g = new FailureGuard({ maxIdenticalFailures: 2 });
    g.record(call("t", { a: 1, b: 2 }), err);
    expect(g.record(call("t", { b: 2, a: 1 }), err)?.reason).toBe("identical-failures");
  });

  it("counts failures of different kinds on the same call separately", () => {
    const g = new FailureGuard({ maxIdenticalFailures: 2, maxConsecutiveDenials: 0 });
    g.record(call("t"), err);
    expect(g.record(call("t"), denied)).toBeUndefined();
    expect(g.record(call("t"), err)?.failures).toBe(2);
  });

  it("a success of the same call clears its streak, so 'three in a row' means in a row", () => {
    const g = new FailureGuard();
    g.record(call("t"), err);
    g.record(call("t"), err);
    expect(g.record(call("t"), good)).toBeUndefined();
    expect(g.record(call("t"), err)).toBeUndefined();
    expect(g.record(call("t"), err)).toBeUndefined();
    expect(g.record(call("t"), err)?.failures).toBe(3);
  });

  it("a success of a different call does not clear it", () => {
    const g = new FailureGuard();
    g.record(call("t", { n: 1 }), err);
    g.record(call("t", { n: 1 }), err);
    g.record(call("other"), good);
    expect(g.record(call("t", { n: 1 }), err)?.reason).toBe("identical-failures");
  });

  it("honours the threshold, never below one, and floors a fraction", () => {
    expect(new FailureGuard({ maxIdenticalFailures: 1 }).record(call("t"), err)?.failures).toBe(1);
    expect(new FailureGuard({ maxIdenticalFailures: 0 }).record(call("t"), err)?.failures).toBe(1);
    expect(new FailureGuard({ maxIdenticalFailures: -5 }).record(call("t"), err)?.failures).toBe(1);
    const g = new FailureGuard({ maxIdenticalFailures: 2.9 });
    expect(g.record(call("t"), err)).toBeUndefined();
    expect(g.record(call("t"), err)?.failures).toBe(2);
  });

  it("copes with arguments that cannot be hashed, grouping them by tool", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(FailureGuard.keyFor("t", cyclic)).toBe("t:unhashable");
    expect(FailureGuard.keyFor("t", { n: Number.NaN })).toBe("t:unhashable");
    const g = new FailureGuard({ maxIdenticalFailures: 2 });
    g.record(call("t", cyclic), err);
    expect(g.record(call("t", cyclic), err)?.failures).toBe(2);
  });

  it("gives different calls different keys", () => {
    expect(FailureGuard.keyFor("a", { x: 1 })).not.toBe(FailureGuard.keyFor("b", { x: 1 }));
    expect(FailureGuard.keyFor("a", { x: 1 })).not.toBe(FailureGuard.keyFor("a", { x: 2 }));
    expect(FailureGuard.keyFor("a", { x: 1, y: 2 })).toBe(FailureGuard.keyFor("a", { y: 2, x: 1 }));
  });
});

describe("FailureGuard: a model fighting the gateway", () => {
  it("trips after five denials in a row, whatever the calls", () => {
    const g = new FailureGuard();
    for (let i = 0; i < 4; i++) expect(g.record(call(`t${i}`), denied)).toBeUndefined();
    expect(g.record(call("t4"), denied)).toEqual({
      reason: "consecutive-denials",
      tool: "t4",
      failures: 5,
    });
  });

  it("an error or a success in between resets the denial streak", () => {
    const g = new FailureGuard();
    for (let i = 0; i < 4; i++) g.record(call(`t${i}`), denied);
    g.record(call("x"), err);
    for (let i = 0; i < 4; i++) expect(g.record(call(`u${i}`), denied)).toBeUndefined();
    g.record(call("y"), good);
    for (let i = 0; i < 4; i++) expect(g.record(call(`v${i}`), denied)).toBeUndefined();
  });

  it("repeating one denied call hits the identical-failure limit first", () => {
    const g = new FailureGuard();
    g.record(call("t"), denied);
    g.record(call("t"), denied);
    expect(g.record(call("t"), denied)?.reason).toBe("identical-failures");
  });

  it("can be tuned or switched off", () => {
    const g2 = new FailureGuard({ maxConsecutiveDenials: 2 });
    g2.record(call("a"), denied);
    expect(g2.record(call("b"), denied)?.reason).toBe("consecutive-denials");
    const off = new FailureGuard({ maxConsecutiveDenials: 0 });
    for (let i = 0; i < 50; i++) expect(off.record(call(`t${i}`), denied)).toBeUndefined();
  });
});

describe("pruneTools", () => {
  const spec = (name: string): ToolSpec => ({
    name,
    description: name,
    inputSchema: { type: "object" },
    actionClass: "read",
  });
  const specs = ["a", "b", "c", "d", "e"].map(spec);
  const names = (s: ToolSpec[]) => s.map((x) => x.name);

  it("keeps everything until the configured number of turns has passed", () => {
    const o = { afterTurns: 3, used: new Set<string>() };
    expect(names(pruneTools(specs, { ...o, turn: 1 }))).toEqual(names(specs));
    expect(names(pruneTools(specs, { ...o, turn: 3 }))).toEqual(names(specs));
    expect(pruneTools(specs, { ...o, turn: 3 })).not.toBe(specs); // a copy
    expect(pruneTools(specs, { ...o, turn: 4 })).toEqual([]);
  });

  it("never removes a tool the skill requires, one already used, or a pinned one", () => {
    const out = pruneTools(specs, {
      afterTurns: 1,
      turn: 9,
      required: new Set(["a", "missing"]),
      used: new Set(["c"]),
      pinned: new Set(["e"]),
    });
    expect(names(out)).toEqual(["a", "c", "e"]);
  });

  it("keeps the required tools even when nothing else survives, in the original order", () => {
    const out = pruneTools(specs, {
      afterTurns: 0,
      turn: 1,
      required: new Set(["d", "b"]),
      used: new Set(),
    });
    expect(names(out)).toEqual(["b", "d"]);
  });

  it("does not change its input", () => {
    const before = JSON.stringify(specs);
    pruneTools(specs, { afterTurns: 0, turn: 5, used: new Set() });
    expect(JSON.stringify(specs)).toBe(before);
  });

  it("never drops a required tool, whatever the turn and the other sets (property)", () => {
    const pick = fc.subarray(["a", "b", "c", "d", "e", "zzz"]);
    fc.assert(
      fc.property(
        fc.nat(8),
        fc.nat(8),
        pick,
        pick,
        pick,
        (afterTurns, turn, required, used, pinned) => {
          const out = names(
            pruneTools(specs, {
              afterTurns,
              turn,
              required: new Set(required),
              used: new Set(used),
              pinned: new Set(pinned),
            }),
          );
          for (const r of required) if (names(specs).includes(r)) expect(out).toContain(r);
          for (const u of used) if (names(specs).includes(u)) expect(out).toContain(u);
          expect(names(specs).filter((n) => out.includes(n))).toEqual(out); // order and subset
        },
      ),
      { numRuns: 200 },
    );
  });
});
