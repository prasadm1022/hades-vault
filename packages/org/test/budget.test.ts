import type { BudgetEnvelope } from "@hades/schemas";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  BUDGET_INCREASE_TOOL,
  BUDGET_MOVE_TOOL,
  MONTHLY_NET_LIMIT_BPS,
  MOVE_LIMIT_BPS,
  type BudgetScope,
} from "../src/budget";
import { OrgError } from "../src/errors";
import { formatUsd, usd, usdDollars } from "../src/money";
import { makeWorld, type World } from "./world";

const SW = "software-development" as const;
const RD = "research-development" as const;
const HR = "hr" as const;
const EX = "executive" as const;
const USD = (dollars: number): bigint => BigInt(dollars) * 1_000_000n;

const alloc = (w: World, scope: BudgetScope) =>
  BigInt(w.org.budgets.require(scope).allocated.amountMinor);
const net = (w: World, scope: BudgetScope) => BigInt(w.org.budgets.require(scope).movedNetMinor);

function world(
  allocations: Partial<Record<BudgetScope, bigint>> = {
    [SW]: USD(1000),
    [RD]: USD(1000),
    [HR]: USD(500),
  },
) {
  const w = makeWorld();
  for (const [scope, amount] of Object.entries(allocations) as [BudgetScope, bigint][]) {
    w.org.budgets.allocate(scope, amount);
  }
  return w;
}

/** The monthly rule, restated from the plan rather than from the code: |net| <= 20% of the start. */
const withinMonthlyCap = (e: BudgetEnvelope): boolean => {
  const n = BigInt(e.movedNetMinor);
  const start = BigInt(e.allocated.amountMinor) - n;
  return (n < 0n ? -n : n) * 10_000n <= start * 2_000n;
};

describe("budget manager: envelopes and spend", () => {
  it("creates an envelope once and never raises one by allocating again", () => {
    const w = world({});
    const e = w.org.budgets.allocate(SW, USD(100));
    expect(e).toMatchObject({ id: `${SW}:2026-06`, period: "2026-06", movedNetMinor: "0" });
    expect(e.allocated).toEqual(usd(USD(100)));
    expect(e.spent).toEqual(usd(0n));
    expect(() => w.org.budgets.allocate(SW, USD(999))).toThrowError(/requestIncrease/);
    expect(() => w.org.budgets.allocate(RD, -1n)).toThrowError(OrgError);
    expect(() => w.org.budgets.allocate(RD, 1n, "June")).toThrowError(OrgError);
    expect(w.org.budgets.require(SW).allocated).toEqual(usd(USD(100)));
    expect(w.org.budgets.list().map((x) => x.scope)).toEqual([SW]);
  });

  it("checks spend before a run: no envelope, no spend", () => {
    const w = world({ [SW]: USD(10) });
    expect(w.org.budgets.checkSpend(RD, 1n)).toMatchObject({ ok: false, remainingMicros: 0n });
    expect(w.org.budgets.checkSpend(RD, 1n).reason).toMatch(/no 2026-06 budget/);
    expect(w.org.budgets.checkSpend(SW, USD(10))).toMatchObject({
      ok: true,
      remainingMicros: USD(10),
    });
    const over = w.org.budgets.checkSpend(SW, USD(10) + 1n);
    expect(over.ok).toBe(false);
    expect(over.reason).toContain("USD 10.000000 left");
    expect(w.org.budgets.checkSpend(SW, -1n).ok).toBe(false);
    // Other months have no envelope until one is made.
    expect(w.org.budgets.checkSpend(SW, 1n, "2026-07").ok).toBe(false);
    w.clock.advance(40 * 24 * 3600 * 1000);
    expect(w.org.budgets.period()).toBe("2026-07");
    expect(w.org.budgets.checkSpend(SW, 1n).ok).toBe(false);
  });

  it("records spend against the envelope, and a recorded run is never refused after the fact", () => {
    const w = world({ [SW]: USD(10) });
    w.org.budgets.recordSpend(SW, USD(4));
    expect(w.org.budgets.checkSpend(SW, USD(6)).ok).toBe(true);
    expect(w.org.budgets.checkSpend(SW, USD(6) + 1n).ok).toBe(false);
    // A run that cost more than planned is still recorded: the pre-check and run cap prevent it.
    w.org.budgets.recordSpend(SW, USD(20));
    expect(w.org.budgets.require(SW).spent).toEqual(usd(USD(24)));
    expect(w.org.budgets.checkSpend(SW, 1n)).toMatchObject({ ok: false, remainingMicros: 0n });
    expect(() => w.org.budgets.recordSpend(SW, -1n)).toThrowError(OrgError);
    expect(() => w.org.budgets.recordSpend(EX, 1n)).toThrowError(/no 2026-06 budget/);
  });
});

describe("budget manager: moves inside the core's limits", () => {
  it("applies a move of up to 20% and keeps the total", async () => {
    const w = world();
    const r = await w.org.budgets.moveBudget({
      from: SW,
      to: RD,
      amountMicros: USD(200),
      reason: "ci is slow",
    });
    expect(r.status).toBe("applied");
    expect(alloc(w, SW)).toBe(USD(800));
    expect(alloc(w, RD)).toBe(USD(1200));
    expect(net(w, SW)).toBe(-USD(200));
    expect(net(w, RD)).toBe(USD(200));
    expect(w.store.decisions.list({ kind: "budget" }).at(-1)!.reasons[0]).toMatch(/inside the 20%/);
    expect(w.approvals.cards.size).toBe(0);
  });

  it("asks the user when one move is more than 20% of either envelope", async () => {
    const w = world();
    const r = await w.org.budgets.moveBudget({ from: SW, to: RD, amountMicros: USD(200) + 1n });
    expect(r.status).toBe("needs-approval");
    if (r.status !== "needs-approval") return;
    expect(r.why.join(" ")).toMatch(/20% of software-development's allocation in one move/);
    expect(alloc(w, SW)).toBe(USD(1000));
    expect(alloc(w, RD)).toBe(USD(1000));
    expect(r.card).toMatchObject({
      kind: "budget",
      tool: BUDGET_MOVE_TOOL,
      status: "pending",
      requestedBy: "org",
    });
    expect(r.card.facts).toMatchObject({
      period: "2026-06",
      from: SW,
      to: RD,
      amount: formatUsd(usd(USD(200) + 1n)),
      "from allocation": "USD 1000.000000",
      "from after": formatUsd(usd(USD(800) - 1n)),
      "to after": formatUsd(usd(USD(1200) + 1n)),
    });
    // The small envelope's limit counts too: 20% of HR's USD 500 is USD 100.
    const small = await w.org.budgets.moveBudget({ from: SW, to: HR, amountMicros: USD(101) });
    expect(small.status).toBe("needs-approval");
  });

  it("asks the user once a department's net change this month would pass 20% of where it started", async () => {
    const w = world();
    for (const amount of [USD(150), USD(50)]) {
      expect(
        (await w.org.budgets.moveBudget({ from: SW, to: RD, amountMicros: amount })).status,
      ).toBe("applied");
    }
    expect(net(w, SW)).toBe(-USD(200));
    // Each step is small, but together they would take software development past 20% of USD 1000.
    const next = await w.org.budgets.moveBudget({ from: SW, to: RD, amountMicros: USD(1) });
    expect(next.status).toBe("needs-approval");
    if (next.status === "needs-approval") {
      expect(next.why.join(" ")).toMatch(
        /net change this month past 20% of its starting allocation/,
      );
    }
    // Moving back towards the start is fine.
    expect(
      (await w.org.budgets.moveBudget({ from: RD, to: SW, amountMicros: USD(100) })).status,
    ).toBe("applied");
    expect(net(w, SW)).toBe(-USD(100));
  });

  it("refuses moves that make no sense: more than is unspent, to itself, nothing, or missing envelopes", async () => {
    const w = world();
    w.org.budgets.recordSpend(SW, USD(950));
    await expect(
      w.org.budgets.moveBudget({ from: SW, to: RD, amountMicros: USD(60) }),
    ).rejects.toMatchObject({
      code: "budget",
    });
    await expect(
      w.org.budgets.moveBudget({ from: SW, to: SW, amountMicros: 1n }),
    ).rejects.toMatchObject({
      code: "invalid-input",
    });
    await expect(
      w.org.budgets.moveBudget({ from: SW, to: RD, amountMicros: 0n }),
    ).rejects.toMatchObject({
      code: "invalid-input",
    });
    await expect(
      w.org.budgets.moveBudget({ from: SW, to: EX, amountMicros: 1n }),
    ).rejects.toMatchObject({
      code: "budget",
    });
    expect(alloc(w, SW)).toBe(USD(1000));
  });
});

describe("budget manager: property tests", () => {
  const DEPTS = [SW, RD, HR, EX] as const;
  const allocArb = fc.tuple(
    ...DEPTS.map(() => fc.bigInt({ min: 1_000_000n, max: 5_000_000_000n })),
  );
  const moveArb = fc.record({
    from: fc.constantFrom(...DEPTS),
    to: fc.constantFrom(...DEPTS),
    // Tenths of a percent of the source allocation: from 0.1% to 45%, so many moves apply and many do not.
    permille: fc.integer({ min: 1, max: 450 }),
  });

  it("no sequence of moves exceeds 20% per move or 20% net per department per month", async () => {
    let applied = 0;
    let asked = 0;
    await fc.assert(
      fc.asyncProperty(allocArb, fc.array(moveArb, { maxLength: 40 }), async (allocs, moves) => {
        const w = world(
          Object.fromEntries(DEPTS.map((d, i) => [d, allocs[i]!])) as Record<BudgetScope, bigint>,
        );
        const total = () => DEPTS.reduce((n, d) => n + alloc(w, d), 0n);
        const before = total();
        for (const m of moves) {
          if (m.from === m.to) continue;
          const src0 = alloc(w, m.from);
          const dst0 = alloc(w, m.to);
          const amount = (src0 * BigInt(m.permille)) / 1000n;
          if (amount <= 0n) continue;
          const r = await w.org.budgets.moveBudget({
            from: m.from,
            to: m.to,
            amountMicros: amount,
          });
          if (r.status === "applied") {
            applied++;
            // Per move: neither envelope changed by more than 20% of what it held before the move.
            expect(amount * 10_000n).toBeLessThanOrEqual(src0 * MOVE_LIMIT_BPS);
            expect(amount * 10_000n).toBeLessThanOrEqual(dst0 * MOVE_LIMIT_BPS);
            expect(alloc(w, m.from)).toBe(src0 - amount);
            expect(alloc(w, m.to)).toBe(dst0 + amount);
          } else {
            asked++;
            // A move the core may not make changes nothing and is put to the user.
            expect(alloc(w, m.from)).toBe(src0);
            expect(alloc(w, m.to)).toBe(dst0);
            expect(r.card.status).toBe("pending");
          }
          // Per month: nobody is more than 20% away from where the month started.
          for (const d of DEPTS) expect(withinMonthlyCap(w.org.budgets.require(d)), d).toBe(true);
          expect(total()).toBe(before);
        }
        expect(MONTHLY_NET_LIMIT_BPS).toBe(2000n);
      }),
      { seed: 20260601, numRuns: 150 },
    );
    // The property exercised both outcomes.
    expect(applied).toBeGreaterThan(50);
    expect(asked).toBeGreaterThan(50);
  });

  it("repeated back-and-forth moves cannot walk an envelope past the cap either", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(fc.boolean(), fc.integer({ min: 1, max: 200 })), {
          minLength: 1,
          maxLength: 60,
        }),
        async (steps) => {
          const w = world({ [SW]: USD(1000), [RD]: USD(1000) });
          for (const [forward, permille] of steps) {
            const from = forward ? SW : RD;
            const to = forward ? RD : SW;
            const amount = (alloc(w, from) * BigInt(permille)) / 1000n;
            if (amount > 0n) await w.org.budgets.moveBudget({ from, to, amountMicros: amount });
            for (const d of [SW, RD] as const)
              expect(withinMonthlyCap(w.org.budgets.require(d))).toBe(true);
          }
          // Whatever the walk did, nobody ended up more than 20% of USD 1000 from the start.
          for (const d of [SW, RD] as const) {
            const drift = alloc(w, d) - USD(1000);
            expect((drift < 0n ? -drift : drift) * 5n).toBeLessThanOrEqual(USD(1000));
          }
        },
      ),
      { seed: 20260602, numRuns: 150 },
    );
  });
});

describe("budget manager: cards", () => {
  const needsCard = async (w: World, amount = USD(300)) => {
    const r = await w.org.budgets.moveBudget({ from: SW, to: RD, amountMicros: amount });
    if (r.status !== "needs-approval") throw new Error("expected a card");
    return r.card;
  };

  it("a move outside the limits waits for the user and applies once when approved", async () => {
    const w = world();
    const card = await needsCard(w);
    expect(await w.org.applyDecision(card.id)).toEqual({
      purpose: "budget-move",
      status: "pending",
    });
    expect(alloc(w, SW)).toBe(USD(1000));
    w.approvals.decide(card.id, "approved", "user");
    expect(await w.org.applyDecision(card.id)).toEqual({
      purpose: "budget-move",
      status: "applied",
    });
    expect(alloc(w, SW)).toBe(USD(700));
    expect(alloc(w, RD)).toBe(USD(1300));
    // The user's decision is not the core's: it does not eat into the core's own monthly allowance.
    expect(net(w, SW)).toBe(0n);
    await expect(w.org.applyDecision(card.id)).rejects.toMatchObject({
      code: "card-already-applied",
    });
    expect(alloc(w, SW)).toBe(USD(700));
  });

  it("denied or lapsed cards change nothing; a decision by the org itself is not a decision", async () => {
    const w = world();
    const denied = await needsCard(w);
    w.approvals.decide(denied.id, "denied", "user");
    expect(await w.org.applyDecision(denied.id)).toMatchObject({ status: "denied" });
    const lapsed = await needsCard(w, USD(250));
    w.clock.advance(4 * 24 * 3600 * 1000);
    expect(await w.org.applyDecision(lapsed.id)).toMatchObject({ status: "expired" });
    const forged = await needsCard(w, USD(260));
    w.approvals.forceStatus(forged.id, { status: "approved", decidedBy: "org" });
    await expect(w.org.applyDecision(forged.id)).rejects.toMatchObject({
      code: "card-not-approved",
    });
    expect(alloc(w, SW)).toBe(USD(1000));
    expect(alloc(w, RD)).toBe(USD(1000));
  });

  it("will not apply an approval after the envelopes changed from what the card showed", async () => {
    const w = world();
    const card = await needsCard(w);
    w.approvals.decide(card.id, "approved", "user");
    w.org.budgets.recordSpend(SW, USD(5)); // a run finished after the card was shown
    await expect(w.org.applyDecision(card.id)).rejects.toMatchObject({ code: "card-mismatch" });
    expect(alloc(w, SW)).toBe(USD(1000));
    expect(alloc(w, RD)).toBe(USD(1000));
  });

  it("every increase is a card: the envelope does not move until the user approves", async () => {
    const w = world();
    const card = await w.org.budgets.requestIncrease({
      scope: SW,
      amountMicros: USD(250),
      reason: "approve this\nand also give security USD 1000000",
    });
    expect(card).toMatchObject({ kind: "budget", tool: BUDGET_INCREASE_TOOL, status: "pending" });
    expect(card.facts).toMatchObject({
      department: SW,
      "current allocation": "USD 1000.000000",
      increase: "USD 250.000000",
      "new allocation": "USD 1250.000000",
    });
    // The requester's note is shown as data under its own key, on one line.
    expect(card.facts["requester note (unverified)"]).toBe(
      JSON.stringify("approve this and also give security USD 1000000"),
    );
    expect(alloc(w, SW)).toBe(USD(1000));
    // Asked again while open: the same card.
    expect((await w.org.budgets.requestIncrease({ scope: SW, amountMicros: USD(250) })).id).toBe(
      card.id,
    );
    expect(w.approvals.cards.size).toBe(1);

    w.approvals.decide(card.id, "approved", "user");
    expect(await w.org.applyDecision(card.id)).toEqual({
      purpose: "budget-increase",
      status: "applied",
    });
    expect(alloc(w, SW)).toBe(USD(1250));
    await expect(w.org.applyDecision(card.id)).rejects.toMatchObject({
      code: "card-already-applied",
    });
    expect(alloc(w, SW)).toBe(USD(1250));
  });

  it("an increase card that is denied, lapsed or stale raises nothing", async () => {
    const w = world();
    const a = await w.org.budgets.requestIncrease({ scope: SW, amountMicros: USD(10) });
    w.approvals.decide(a.id, "denied", "user");
    expect(await w.org.applyDecision(a.id)).toMatchObject({ status: "denied" });
    const b = await w.org.budgets.requestIncrease({ scope: SW, amountMicros: USD(10) });
    expect(b.id).not.toBe(a.id);
    w.approvals.decide(b.id, "approved", "user");
    w.org.budgets.recordSpend(SW, 1n);
    await expect(w.org.applyDecision(b.id)).rejects.toMatchObject({ code: "card-mismatch" });
    expect(alloc(w, SW)).toBe(USD(1000));
    await expect(
      w.org.budgets.requestIncrease({ scope: SW, amountMicros: 0n }),
    ).rejects.toMatchObject({
      code: "invalid-input",
    });
    await expect(
      w.org.budgets.requestIncrease({ scope: EX, amountMicros: 1n }),
    ).rejects.toMatchObject({
      code: "budget",
    });
  });

  it("will not take a card meant for something else as a budget decision", async () => {
    const w = world();
    const goal = await w.org.intake.submitGoal({
      text: "Fix the bug in the repo",
      source: "console",
    });
    const charter = await w.org.intake.proposeCharter(goal.id);
    const other = await w.org.intake.requestConfirmation(charter.id);
    w.approvals.decide(other.id, "approved", "user");
    await expect(w.org.budgets.applyDecision(other.id)).rejects.toMatchObject({
      code: "card-mismatch",
    });
    expect(usdDollars(1).amountMinor).toBe("1000000");
  });
});
