import type { ApprovalCard, BudgetEnvelope } from "@hades/schemas";
import { OrgCards } from "./cards";
import { audit, logDecision, type OrgDeps } from "./context";
import { fail } from "./errors";
import { absBig, assertUsdMicros, formatUsd, usd } from "./money";
import type { CardLink } from "./model";
import { oneLine, quoted } from "./text";

export type BudgetScope = BudgetEnvelope["scope"];

/** Basis points: 2000 is 20%. */
export const MOVE_LIMIT_BPS = 2000n;
export const MONTHLY_NET_LIMIT_BPS = 2000n;
const BPS = 10_000n;

export const BUDGET_MOVE_TOOL = "org.budget.move";
export const BUDGET_INCREASE_TOOL = "org.budget.increase";

export const periodOf = (d: Date): string => d.toISOString().slice(0, 7);
export const envelopeId = (scope: BudgetScope, period: string): string => `${scope}:${period}`;

export interface MoveInput {
  from: BudgetScope;
  to: BudgetScope;
  /** USD micro-dollars. */
  amountMicros: bigint;
  period?: string;
  /** Note from the requester; shown on the card as unverified text. */
  reason?: string;
}

export type MoveResult =
  | { status: "applied"; from: BudgetEnvelope; to: BudgetEnvelope }
  | { status: "needs-approval"; card: ApprovalCard; why: string[] };

export interface SpendCheck {
  ok: boolean;
  remainingMicros: bigint;
  reason?: string;
}

/**
 * Monthly envelopes per department, in USD micro-dollars (scale 6, the unit cost accounting uses).
 * The core can shuffle money between envelopes only inside two limits: one move changes neither
 * envelope by more than 20% of its allocation, and a department's net change this month stays
 * within 20% of what it started the month with. Anything else, and every increase, is a card.
 */
export class BudgetManager {
  private readonly cards: OrgCards;

  constructor(
    private readonly deps: OrgDeps,
    cards?: OrgCards,
  ) {
    this.cards = cards ?? new OrgCards(deps);
  }

  period(): string {
    return periodOf(this.deps.clock.now());
  }

  get(scope: BudgetScope, period = this.period()): BudgetEnvelope | undefined {
    return this.deps.store.budgets.get(envelopeId(scope, period));
  }

  require(scope: BudgetScope, period = this.period()): BudgetEnvelope {
    return this.get(scope, period) ?? fail("budget", `no ${period} budget for ${scope}`);
  }

  /**
   * Create an envelope. This is configuration the user typed (CLI), not something agents call.
   * It never raises an existing envelope: that is `requestIncrease`, which needs a card.
   */
  allocate(scope: BudgetScope, amountMicros: bigint, period = this.period()): BudgetEnvelope {
    if (amountMicros < 0n) fail("invalid-input", "allocation cannot be negative");
    if (!/^\d{4}-\d{2}$/.test(period)) fail("invalid-input", `bad period ${period}`);
    const id = envelopeId(scope, period);
    if (this.deps.store.budgets.get(id)) {
      fail("budget", `envelope ${id} exists; raise it with requestIncrease (needs your approval)`);
    }
    return this.deps.store.budgets.put({
      id,
      scope,
      period,
      allocated: usd(amountMicros),
      spent: usd(0n),
      movedNetMinor: "0",
    });
  }

  /** Spend check before a run starts. Fails closed: no envelope means no spend. */
  checkSpend(scope: BudgetScope, estimateMicros: bigint, period = this.period()): SpendCheck {
    const env = this.get(scope, period);
    if (!env) return { ok: false, remainingMicros: 0n, reason: `no ${period} budget for ${scope}` };
    const remaining =
      assertUsdMicros(env.allocated, "allocated") - assertUsdMicros(env.spent, "spent");
    if (estimateMicros < 0n)
      return { ok: false, remainingMicros: remaining, reason: "negative estimate" };
    if (estimateMicros > remaining) {
      return {
        ok: false,
        remainingMicros: remaining > 0n ? remaining : 0n,
        reason: `${scope} has ${formatUsd(usd(remaining > 0n ? remaining : 0n))} left this month; this run needs up to ${formatUsd(usd(estimateMicros))}`,
      };
    }
    return { ok: true, remainingMicros: remaining };
  }

  /** Record what a run cost. Spend is never refused after the fact; the pre-check and run cap prevent it. */
  recordSpend(scope: BudgetScope, costMicros: bigint, period = this.period()): BudgetEnvelope {
    if (costMicros < 0n) fail("invalid-input", "cost cannot be negative");
    const env = this.require(scope, period);
    return this.deps.store.budgets.put({
      ...env,
      spent: usd(assertUsdMicros(env.spent, "spent") + costMicros),
    });
  }

  /** Move money between envelopes if the core is allowed to; otherwise ask the user. */
  async moveBudget(input: MoveInput): Promise<MoveResult> {
    const period = input.period ?? this.period();
    if (input.amountMicros <= 0n) fail("invalid-input", "move amount must be positive");
    if (input.from === input.to) fail("invalid-input", "cannot move budget to itself");
    const src = this.require(input.from, period);
    const dst = this.require(input.to, period);
    const amount = input.amountMicros;
    const srcAlloc = assertUsdMicros(src.allocated, "source");
    const dstAlloc = assertUsdMicros(dst.allocated, "target");
    const available = srcAlloc - assertUsdMicros(src.spent, "source spent");
    if (amount > available) {
      fail(
        "budget",
        `${input.from} has only ${formatUsd(usd(available > 0n ? available : 0n))} unspent to give`,
      );
    }
    const why = this.limitProblems(src, dst, amount);
    if (why.length === 0) {
      const srcNew = this.deps.store.budgets.put({
        ...src,
        allocated: usd(srcAlloc - amount),
        movedNetMinor: (BigInt(src.movedNetMinor) - amount).toString(),
      });
      const dstNew = this.deps.store.budgets.put({
        ...dst,
        allocated: usd(dstAlloc + amount),
        movedNetMinor: (BigInt(dst.movedNetMinor) + amount).toString(),
      });
      logDecision(this.deps, {
        kind: "budget",
        subject: `${input.from}->${input.to}`,
        summary: `moved ${formatUsd(usd(amount))} from ${input.from} to ${input.to}`,
        reasons: ["inside the 20% per-move and 20% monthly limits"],
        data: {
          period,
          amountMicros: amount.toString(),
          note: input.reason ? oneLine(input.reason, 120) : null,
        },
      });
      await audit(this.deps, "budget.moved", `${input.from}->${input.to}`, {
        period,
        amountMicros: amount.toString(),
      });
      return { status: "applied", from: srcNew, to: dstNew };
    }
    const card = await this.cards.create({
      purpose: "budget-move",
      kind: "budget",
      subjectId: `${input.from}->${input.to}:${period}`,
      tool: BUDGET_MOVE_TOOL,
      args: this.moveArgs(src, dst, amount),
      title: `Move ${formatUsd(usd(amount))} from ${input.from} to ${input.to}`,
      summary: `This move is outside what the core may do alone (${why.join("; ")}). Approve to apply it.`,
      facts: {
        period,
        from: input.from,
        to: input.to,
        amount: formatUsd(usd(amount)),
        "from allocation": formatUsd(src.allocated),
        "to allocation": formatUsd(dst.allocated),
        "from after": formatUsd(usd(srcAlloc - amount)),
        "to after": formatUsd(usd(dstAlloc + amount)),
        "requester note (unverified)": input.reason ? quoted(input.reason, 120) : "none",
      },
      payload: { from: input.from, to: input.to, period, amountMicros: amount.toString() },
    });
    return { status: "needs-approval", card, why };
  }

  /** Ask the user to raise an envelope. Reuses an open card for the same envelope. */
  async requestIncrease(input: {
    scope: BudgetScope;
    amountMicros: bigint;
    period?: string;
    reason?: string;
  }): Promise<ApprovalCard> {
    const period = input.period ?? this.period();
    if (input.amountMicros <= 0n) fail("invalid-input", "increase must be positive");
    const env = this.require(input.scope, period);
    const subjectId = env.id;
    const open = this.deps.store.cardLinks
      .list({ purpose: "budget-increase", subjectId })
      .find((l) => !l.appliedAt);
    if (open) {
      const existing = await this.deps.approvals.get(open.id);
      if (existing && existing.status === "pending") return existing;
    }
    const alloc = assertUsdMicros(env.allocated, "allocated");
    return this.cards.create({
      purpose: "budget-increase",
      kind: "budget",
      subjectId,
      tool: BUDGET_INCREASE_TOOL,
      args: {
        envelope: env.id,
        allocated: env.allocated,
        spent: env.spent,
        increaseMicros: input.amountMicros.toString(),
      },
      title: `Raise ${input.scope} budget by ${formatUsd(usd(input.amountMicros))}`,
      summary: `${input.scope} needs more budget for ${period}. Approve to raise its envelope; otherwise work that needs it waits.`,
      facts: {
        period,
        department: input.scope,
        "current allocation": formatUsd(env.allocated),
        spent: formatUsd(env.spent),
        increase: formatUsd(usd(input.amountMicros)),
        "new allocation": formatUsd(usd(alloc + input.amountMicros)),
        "requester note (unverified)": input.reason ? quoted(input.reason, 120) : "none",
      },
      payload: { scope: input.scope, period, increaseMicros: input.amountMicros.toString() },
    });
  }

  /** Decision handler for budget cards. Applies an approved card exactly once. */
  async applyDecision(
    cardId: string,
  ): Promise<{ status: "pending" | "applied" | "denied" | "expired"; cardId: string }> {
    const link = this.deps.store.cardLinks.require(cardId);
    if (link.purpose !== "budget-move" && link.purpose !== "budget-increase") {
      fail("card-mismatch", `card ${cardId} is not a budget card`);
    }
    const res = await this.cards.resolve(cardId, link.purpose);
    if (res.outcome === "pending") return { status: "pending", cardId };
    if (res.outcome !== "approved") {
      this.cards.markApplied(res.link, res.outcome);
      await audit(this.deps, `budget.${res.outcome}`, cardId);
      return { status: res.outcome, cardId };
    }
    if (link.purpose === "budget-increase") this.applyIncrease(res.link);
    else this.applyApprovedMove(res.link);
    this.cards.markApplied(res.link, "approved");
    await audit(this.deps, "budget.approved-applied", cardId, { purpose: link.purpose });
    return { status: "applied", cardId };
  }

  private applyIncrease(link: CardLink): void {
    const scope = String(link.payload.scope) as BudgetScope;
    const period = String(link.payload.period);
    const inc = BigInt(String(link.payload.increaseMicros));
    const env = this.require(scope, period);
    // The envelope must be exactly what the user saw on the card.
    this.cards.assertArgs(link, {
      envelope: env.id,
      allocated: env.allocated,
      spent: env.spent,
      increaseMicros: inc.toString(),
    });
    this.deps.store.budgets.put({
      ...env,
      allocated: usd(assertUsdMicros(env.allocated, "allocated") + inc),
    });
    logDecision(this.deps, {
      kind: "budget",
      subject: env.id,
      summary: `raised ${scope} by ${formatUsd(usd(inc))}`,
      reasons: [`card ${link.id} approved`],
      data: { period },
    });
  }

  private applyApprovedMove(link: CardLink): void {
    const from = String(link.payload.from) as BudgetScope;
    const to = String(link.payload.to) as BudgetScope;
    const period = String(link.payload.period);
    const amount = BigInt(String(link.payload.amountMicros));
    const src = this.require(from, period);
    const dst = this.require(to, period);
    this.cards.assertArgs(link, this.moveArgs(src, dst, amount));
    const srcAlloc = assertUsdMicros(src.allocated, "source");
    if (amount > srcAlloc - assertUsdMicros(src.spent, "source spent")) {
      fail("budget", `${from} no longer has that much unspent`);
    }
    // A user-approved move is the user's decision, so it does not count against the core's monthly cap.
    this.deps.store.transaction(() => {
      this.deps.store.budgets.put({ ...src, allocated: usd(srcAlloc - amount) });
      this.deps.store.budgets.put({
        ...dst,
        allocated: usd(assertUsdMicros(dst.allocated, "target") + amount),
      });
    });
    logDecision(this.deps, {
      kind: "budget",
      subject: `${from}->${to}`,
      summary: `moved ${formatUsd(usd(amount))} from ${from} to ${to} (user approved)`,
      reasons: [`card ${link.id} approved`],
      data: { period },
    });
  }

  private moveArgs(src: BudgetEnvelope, dst: BudgetEnvelope, amount: bigint): unknown {
    const snap = (e: BudgetEnvelope): unknown => ({
      id: e.id,
      allocated: e.allocated,
      spent: e.spent,
      movedNetMinor: e.movedNetMinor,
    });
    return { from: snap(src), to: snap(dst), amountMicros: amount.toString() };
  }

  /** Why the core may not make this move on its own. Empty means it may. */
  private limitProblems(src: BudgetEnvelope, dst: BudgetEnvelope, amount: bigint): string[] {
    const problems: string[] = [];
    const srcAlloc = BigInt(src.allocated.amountMinor);
    const dstAlloc = BigInt(dst.allocated.amountMinor);
    if (amount * BPS > srcAlloc * MOVE_LIMIT_BPS)
      problems.push(`more than 20% of ${src.scope}'s allocation in one move`);
    if (amount * BPS > dstAlloc * MOVE_LIMIT_BPS)
      problems.push(`more than 20% of ${dst.scope}'s allocation in one move`);
    const check = (e: BudgetEnvelope, delta: bigint): void => {
      const net = BigInt(e.movedNetMinor) + delta;
      const original = BigInt(e.allocated.amountMinor) - BigInt(e.movedNetMinor);
      if (absBig(net) * BPS > original * MONTHLY_NET_LIMIT_BPS) {
        problems.push(
          `would take ${e.scope}'s net change this month past 20% of its starting allocation`,
        );
      }
    };
    check(src, -amount);
    check(dst, amount);
    return problems;
  }

  /** All envelopes of a period, for reports. */
  list(period = this.period()): BudgetEnvelope[] {
    return this.deps.store.budgets.list({ period });
  }
}
