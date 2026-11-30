/** HV-055: conflicting goals resolve by priority, then deadline; ties go to the user as a card. */
import fc from "fast-check";
import type { Charter } from "@hades/schemas";
import { describe, expect, it } from "vitest";
import { CONFLICT_TOOL, DEFAULT_AGING_INTERVAL_MS, describeRank } from "../src/conflicts";
import { OrgError } from "../src/errors";
import { makeWorld, type World } from "./world";

const DAY = 24 * 3600 * 1000;
const NOW = Date.parse("2026-06-01T09:00:00.000Z");

function charter(id: string, over: Partial<Charter> = {}): Charter {
  return {
    id,
    goalId: `goal_${id}`,
    title: `Goal ${id}`,
    objectives: ["do the thing"],
    constraints: [],
    successCriteria: ["it is done"],
    priority: 3,
    leadDepartment: "software-development",
    supportingDepartments: [],
    status: "active",
    confirmedAt: new Date(NOW).toISOString(),
    ...over,
  };
}
const put = (w: World, ...cs: Charter[]) => cs.forEach((c) => w.store.charters.put(c));
const ids = (w: World) => w.org.conflicts.order().ordered.map((r) => r.charter.id);
const iso = (ms: number) => new Date(ms).toISOString();

describe("ordering: priority, then deadline", () => {
  it("puts priority 1 first, and breaks equal priorities by the earlier deadline", () => {
    const w = makeWorld();
    put(
      w,
      charter("a", { priority: 3, deadline: iso(NOW + 5 * DAY) }),
      charter("b", { priority: 1, deadline: iso(NOW + 30 * DAY) }),
      charter("c", { priority: 3, deadline: iso(NOW + 2 * DAY) }),
      charter("d", { priority: 5 }),
    );
    expect(ids(w)).toEqual(["b", "c", "a", "d"]);
    expect(w.org.conflicts.order().unresolvedTies).toEqual([]);
    expect(w.org.conflicts.next()?.id).toBe("b");
  });

  it("puts a charter with no deadline after one that has a deadline at the same priority", () => {
    const w = makeWorld();
    put(w, charter("none"), charter("dated", { deadline: iso(NOW + 400 * DAY) }));
    expect(ids(w)).toEqual(["dated", "none"]);
  });

  it("only competes confirmed and active charters", () => {
    const w = makeWorld();
    put(
      w,
      charter("active", { priority: 4 }),
      charter("confirmed", { priority: 5, status: "confirmed" }),
      charter("draft", { priority: 1, status: "draft" }),
      charter("done", { priority: 1, status: "signed-off" }),
      charter("gone", { priority: 1, status: "cancelled" }),
    );
    expect(w.org.conflicts.contenders().map((c) => c.id)).toEqual(["active", "confirmed"]);
    expect(ids(w)).toEqual(["active", "confirmed"]);
  });

  it("is deterministic: the order never depends on the order they were stored or listed in (property)", () => {
    const cs = [
      charter("a", { priority: 2 }),
      charter("b", { priority: 2, deadline: iso(NOW + DAY) }),
      charter("c", { priority: 4 }),
      charter("d", { priority: 1, deadline: iso(NOW + 9 * DAY) }),
      charter("e", { priority: 2 }),
    ];
    const w = makeWorld();
    const base = w.org.conflicts.order(cs);
    fc.assert(
      fc.property(
        fc.shuffledSubarray(cs, { minLength: cs.length, maxLength: cs.length }),
        (perm) => {
          const o = w.org.conflicts.order(perm);
          expect(o.ordered.map((r) => r.charter.id)).toEqual(base.ordered.map((r) => r.charter.id));
          expect(o.unresolvedTies).toEqual(base.unresolvedTies);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("describes a rank in words, showing aging and a tie", () => {
    const w = makeWorld();
    put(
      w,
      charter("t1", { title: "Ship it", priority: 2 }),
      charter("t2", { title: "Ship that", priority: 2 }),
    );
    const [first] = w.org.conflicts.order().ordered;
    expect(describeRank(first!)).toBe("Ship it: priority 2 (tied)");
  });
});

describe("ties go to the user", () => {
  const tie = () => {
    const w = makeWorld();
    put(
      w,
      charter("a", { title: "Alpha" }),
      charter("b", { title: "Beta" }),
      charter("c", { priority: 1 }),
    );
    return w;
  };

  it("flags charters with the same priority and deadline, and picks no winner among them", () => {
    const w = tie();
    const o = w.org.conflicts.order();
    expect(o.unresolvedTies).toEqual([["a", "b"]]);
    expect(o.ordered.map((r) => [r.charter.id, r.tied])).toEqual([
      ["c", false],
      ["a", true],
      ["b", true],
    ]);
    expect(w.org.conflicts.next()?.id).toBe("c");
    // With the tie alone there is no next charter until the user decides.
    expect(
      w.org.conflicts.next([w.store.charters.require("a"), w.store.charters.require("b")]),
    ).toBeUndefined();
  });

  it("asks once per tied group with the facts restated from the stored charters", async () => {
    const w = tie();
    const [card, ...rest] = await w.org.conflicts.requestTieDecisions();
    expect(rest).toEqual([]);
    expect(card).toMatchObject({ kind: "other", tool: CONFLICT_TOOL, requestedBy: "org" });
    expect(card?.requires).toMatchObject({ stepUp: true });
    expect(card?.title).toBe("Choose which goal goes first (2 tied)");
    expect(card?.facts).toEqual({
      "proposed position 1": '"Alpha" (a) priority 3, deadline none',
      "proposed position 2": '"Beta" (b) priority 3, deadline none',
    });
    expect(card?.summary).toMatch(/Nothing in the group starts until you decide/);
    // Asking again reuses the open card instead of bothering the user twice.
    const again = await w.org.conflicts.requestTieDecisions();
    expect(again.map((c) => c.id)).toEqual([card?.id]);
    expect(w.approvals.requested).toHaveLength(1);
  });

  it("asks nothing when there is no tie", async () => {
    const w = makeWorld();
    put(w, charter("a", { priority: 1 }), charter("b", { priority: 2 }));
    expect(await w.org.conflicts.requestTieDecisions()).toEqual([]);
    expect(w.approvals.requested).toHaveLength(0);
  });

  it("keeps the proposed order when the user approves, and reverses it when the user denies", async () => {
    for (const [verdict, want] of [
      ["approved", ["a", "b"]],
      ["denied", ["b", "a"]],
    ] as const) {
      const w = tie();
      const [card] = await w.org.conflicts.requestTieDecisions();
      w.approvals.decide(card!.id, verdict, "user");
      expect(await w.org.applyDecision(card!.id)).toEqual({
        purpose: "conflict-tie",
        status: "ordered",
      });
      const o = w.org.conflicts.order();
      expect(o.unresolvedTies).toEqual([]);
      expect(o.ordered.map((r) => [r.charter.id, r.tied])).toEqual([
        ["c", false],
        ...want.map((i) => [i, false]),
      ]);
      const decision = w.store.decisions.list({ kind: "conflict" }).at(-1)!;
      expect(decision.data.order).toEqual(want);
      expect(w.audit.entries.map((e) => e.action)).toContain("conflict.ordered");
    }
  });

  it("changes nothing while the card is pending or after it lapses, and a new card can be asked for", async () => {
    const w = tie();
    const [card] = await w.org.conflicts.requestTieDecisions();
    expect(await w.org.conflicts.applyTieDecision(card!.id)).toEqual({ status: "pending" });
    w.clock.advance(4 * DAY); // cards live 3 days and expire to deny
    expect(await w.org.conflicts.applyTieDecision(card!.id)).toEqual({ status: "expired" });
    expect(w.org.conflicts.order().unresolvedTies).toEqual([["a", "b"]]);
    const [fresh] = await w.org.conflicts.requestTieDecisions();
    expect(fresh?.id).not.toBe(card?.id);
  });

  it("does not take a decision made by the org itself, by nobody, or by the requester", async () => {
    for (const by of ["org", "", " , "]) {
      const w = tie();
      const [card] = await w.org.conflicts.requestTieDecisions();
      w.approvals.decide(card!.id, "approved", by);
      await expect(w.org.applyDecision(card!.id), JSON.stringify(by)).rejects.toMatchObject({
        code: "card-not-approved",
      });
      expect(w.org.conflicts.order().unresolvedTies).toEqual([["a", "b"]]);
    }
  });

  it("refuses a stale card: the charters changed after the user was shown them", async () => {
    const w = tie();
    const [card] = await w.org.conflicts.requestTieDecisions();
    w.approvals.decide(card!.id, "approved", "user");
    w.store.charters.put({ ...w.store.charters.require("a"), priority: 2 });
    await expect(w.org.applyDecision(card!.id)).rejects.toMatchObject({ code: "card-mismatch" });
    expect(w.org.conflicts.order().unresolvedTies).toEqual([]); // no longer a tie at all
    expect(w.store.decisions.list({ kind: "conflict" })).toEqual([]);
  });

  it("applies a decision once, and only through a card org made for this purpose", async () => {
    const w = tie();
    const [card] = await w.org.conflicts.requestTieDecisions();
    w.approvals.decide(card!.id, "approved", "user");
    await w.org.applyDecision(card!.id);
    await expect(w.org.applyDecision(card!.id)).rejects.toMatchObject({
      code: "card-already-applied",
    });
    await expect(w.org.conflicts.applyTieDecision("card_forged")).rejects.toMatchObject({
      code: "not-found",
    });
    // A card of another purpose is not a tie decision.
    const w2 = makeWorld();
    put(w2, charter("x"));
    const other = await w2.org.cards.create({
      purpose: "signoff",
      kind: "signoff",
      subjectId: "x",
      tool: "org.charter.signoff",
      args: {},
      title: "t",
      summary: "s",
      facts: {},
    });
    w2.approvals.decide(other.id, "approved", "user");
    await expect(w2.org.conflicts.applyTieDecision(other.id)).rejects.toBeInstanceOf(OrgError);
  });

  it("does not reuse a decision for a group with a different membership", async () => {
    const w = tie();
    const [card] = await w.org.conflicts.requestTieDecisions();
    w.approvals.decide(card!.id, "approved", "user");
    await w.org.applyDecision(card!.id);
    put(w, charter("d", { title: "Delta" })); // joins the same rank and deadline
    const o = w.org.conflicts.order();
    expect(o.unresolvedTies).toEqual([["a", "b", "d"]]);
    expect(o.ordered.filter((r) => r.tied).map((r) => r.charter.id)).toEqual(["a", "b", "d"]);
  });

  it("treats a tie after aging as a tie too", () => {
    const w = makeWorld();
    put(
      w,
      charter("old", { priority: 3, confirmedAt: iso(NOW - 8 * DAY) }), // ages to 2
      charter("new", { priority: 2 }),
    );
    expect(w.org.conflicts.order().unresolvedTies).toEqual([["new", "old"]]);
  });
});

describe("the starvation guard", () => {
  it("moves a waiting charter up one step per interval, until it outranks newer, more urgent work", () => {
    const w = makeWorld();
    put(
      w,
      charter("urgent", { priority: 1 }),
      charter("patient", { priority: 5, confirmedAt: iso(NOW - 3 * DEFAULT_AGING_INTERVAL_MS) }),
    );
    const r = w.org.conflicts.rank(w.store.charters.require("patient"));
    expect(r).toMatchObject({ priority: 5, effective: 2, agedSteps: 3 });
    expect(ids(w)).toEqual(["urgent", "patient"]);
    w.clock.advance(4 * DEFAULT_AGING_INTERVAL_MS);
    // A new, urgent charter arrives at that point (the old one aged too, so it is replaced).
    w.store.charters.put({
      ...w.store.charters.require("urgent"),
      confirmedAt: w.clock.now().toISOString(),
    });
    // Seven intervals old: effective priority is -2, below any new charter's best, so it goes first.
    const later = w.org.conflicts.rank(w.store.charters.require("patient"));
    expect(later.effective).toBe(-2);
    expect(w.org.conflicts.order().ordered[0]?.charter.id).toBe("patient");
  });

  it("does not age before the first interval, and honours a custom interval", () => {
    const w = makeWorld();
    put(w, charter("c", { priority: 4, confirmedAt: iso(NOW - (DEFAULT_AGING_INTERVAL_MS - 1)) }));
    expect(w.org.conflicts.rank(w.store.charters.require("c")).agedSteps).toBe(0);
    const fast = makeWorld({ org: { agingIntervalMs: DAY } });
    put(fast, charter("c", { priority: 4, confirmedAt: iso(NOW - 2.5 * DAY) }));
    expect(fast.org.conflicts.rank(fast.store.charters.require("c")).agedSteps).toBe(2);
  });

  it("never ages a charter that has no confirmation time, and never ages into the future", () => {
    const w = makeWorld();
    const { confirmedAt: _drop, ...bare } = charter("x", { priority: 5 });
    expect(w.org.conflicts.rank(bare as Charter).agedSteps).toBe(0);
    expect(w.org.conflicts.rank(charter("y", { confirmedAt: iso(NOW + 9 * DAY) })).agedSteps).toBe(
      0,
    );
  });

  it("is what keeps low-priority work from waiting forever: some wait always lets it go first (property)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 5 }), (low) => {
        const w = makeWorld();
        const waited = (5 + low) * DEFAULT_AGING_INTERVAL_MS;
        put(
          w,
          charter("low", { priority: low, confirmedAt: iso(NOW - waited) }),
          charter("fresh", { priority: 1 }),
        );
        expect(w.org.conflicts.order().ordered[0]?.charter.id).toBe("low");
      }),
      { numRuns: 20 },
    );
  });
});
