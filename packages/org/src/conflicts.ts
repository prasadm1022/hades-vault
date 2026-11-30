import type { ApprovalCard, Charter } from "@hades/schemas";
import { OrgCards } from "./cards";
import { audit, logDecision, type OrgDeps } from "./context";
import { fail } from "./errors";
import { oneLine, quoted } from "./text";

export const CONFLICT_TOOL = "org.conflict.order";
/** A charter that has waited this long moves up one priority step. */
export const DEFAULT_AGING_INTERVAL_MS = 7 * 24 * 3600 * 1000;

export interface RankedCharter {
  charter: Charter;
  /** The charter's own priority, 1 highest. */
  priority: number;
  /** Priority after aging. It can drop below 1 so a long-waiting goal eventually outranks any new one. */
  effective: number;
  agedSteps: number;
  deadlineMs: number;
  /** True when it shares its rank and deadline with another charter and the user has not ordered them. */
  tied: boolean;
}

export interface Ordering {
  ordered: RankedCharter[];
  /** Groups of charter ids that tie and still need the user. */
  unresolvedTies: string[][];
}

const groupKey = (ids: readonly string[]): string => `tie:${[...ids].sort().join("+")}`;

/**
 * Conflicting charters resolve by priority, then deadline. The same priority and deadline is a tie
 * and goes to the user as a card; org never picks between them. A starvation guard ages waiting
 * charters so low priority work is not postponed forever.
 */
export class ConflictResolver {
  private readonly cards: OrgCards;

  constructor(
    private readonly deps: OrgDeps,
    private readonly opts: { agingIntervalMs?: number; cards?: OrgCards } = {},
  ) {
    this.cards = opts.cards ?? new OrgCards(deps);
  }

  rank(charter: Charter): RankedCharter {
    const interval = this.opts.agingIntervalMs ?? DEFAULT_AGING_INTERVAL_MS;
    const since = charter.confirmedAt
      ? Date.parse(charter.confirmedAt)
      : this.deps.clock.now().getTime();
    const waited = Math.max(0, this.deps.clock.now().getTime() - since);
    const agedSteps = Math.floor(waited / interval);
    return {
      charter,
      priority: charter.priority,
      effective: charter.priority - agedSteps,
      agedSteps,
      deadlineMs: charter.deadline ? Date.parse(charter.deadline) : Number.POSITIVE_INFINITY,
      tied: false,
    };
  }

  /** Charters that compete for the company's attention: confirmed or active, not finished. */
  contenders(): Charter[] {
    return this.deps.store.charters
      .list()
      .filter((c) => c.status === "confirmed" || c.status === "active");
  }

  order(charters: readonly Charter[] = this.contenders()): Ordering {
    const ranked = charters.map((c) => this.rank(c));
    // The id is only a stable presentation order inside a tie; it never decides one.
    ranked.sort(
      (a, b) =>
        a.effective - b.effective ||
        a.deadlineMs - b.deadlineMs ||
        (a.charter.id < b.charter.id ? -1 : 1),
    );
    const unresolvedTies: string[][] = [];
    const out: RankedCharter[] = [];
    for (let i = 0; i < ranked.length;) {
      let j = i + 1;
      while (
        j < ranked.length &&
        ranked[j]!.effective === ranked[i]!.effective &&
        ranked[j]!.deadlineMs === ranked[i]!.deadlineMs
      )
        j++;
      const group = ranked.slice(i, j);
      if (group.length > 1) {
        const ids = group.map((g) => g.charter.id);
        const resolved = this.resolution(ids);
        if (resolved) {
          for (const id of resolved)
            out.push({ ...group.find((g) => g.charter.id === id)!, tied: false });
        } else {
          unresolvedTies.push(ids);
          for (const g of group) out.push({ ...g, tied: true });
        }
      } else out.push(group[0]!);
      i = j;
    }
    return { ordered: out, unresolvedTies };
  }

  /** The charter that should get the company's attention now, or undefined while the user must decide a tie. */
  next(charters?: readonly Charter[]): Charter | undefined {
    const first = this.order(charters).ordered[0];
    return first && !first.tied ? first.charter : undefined;
  }

  /** One card per unresolved tie group. Existing open cards are reused. */
  async requestTieDecisions(charters?: readonly Charter[]): Promise<ApprovalCard[]> {
    const { unresolvedTies } = this.order(charters);
    const out: ApprovalCard[] = [];
    for (const ids of unresolvedTies) {
      const subjectId = groupKey(ids);
      const open = this.deps.store.cardLinks
        .list({ purpose: "conflict-tie", subjectId })
        .find((l) => !l.appliedAt);
      const existing = open ? await this.deps.approvals.get(open.id) : undefined;
      if (existing && existing.status === "pending") {
        out.push(existing);
        continue;
      }
      const group = ids.map((id) => this.deps.store.charters.require(id));
      const facts: Record<string, string> = {};
      group.forEach((c, i) => {
        facts[`proposed position ${i + 1}`] =
          `${quoted(c.title, 80)} (${c.id}) priority ${c.priority}, deadline ${c.deadline ?? "none"}`;
      });
      out.push(
        await this.cards.create({
          purpose: "conflict-tie",
          kind: "other",
          subjectId,
          tool: CONFLICT_TOOL,
          args: group.map((c) => ({
            id: c.id,
            priority: c.priority,
            deadline: c.deadline ?? null,
            status: c.status,
          })),
          title: `Choose which goal goes first (${group.length} tied)`,
          summary:
            `${group.length} goals have the same priority and deadline. Approve to run them in the order listed; ` +
            `deny to run them in reverse. Nothing in the group starts until you decide.`,
          facts,
          payload: { order: ids },
        }),
      );
    }
    return out;
  }

  async applyTieDecision(
    cardId: string,
  ): Promise<{ status: "pending" | "ordered" | "expired"; order?: string[] }> {
    const res = await this.cards.resolve(cardId, "conflict-tie");
    if (res.outcome === "pending") return { status: "pending" };
    const proposed =
      (res.link.payload.order as string[] | undefined) ??
      fail("card-mismatch", "card has no order");
    const group = proposed.map((id) => this.deps.store.charters.require(id));
    this.cards.assertArgs(
      res.link,
      group.map((c) => ({
        id: c.id,
        priority: c.priority,
        deadline: c.deadline ?? null,
        status: c.status,
      })),
    );
    if (res.outcome === "expired") {
      // No decision was made; the tie stays open and a fresh card can be requested.
      this.cards.markApplied(res.link, "expired");
      return { status: "expired" };
    }
    const order = res.outcome === "approved" ? proposed : [...proposed].reverse();
    this.deps.store.transaction(() => {
      this.cards.markApplied(res.link, res.outcome);
      logDecision(this.deps, {
        kind: "conflict",
        subject: groupKey(proposed),
        summary: `user ordered tied goals: ${order.join(" > ")}`,
        reasons: [
          res.outcome === "approved"
            ? "user kept the proposed order"
            : "user reversed the proposed order",
        ],
        data: { order, cardId },
      });
    });
    await audit(this.deps, "conflict.ordered", groupKey(proposed), { order, cardId });
    return { status: "ordered", order };
  }

  private resolution(ids: readonly string[]): string[] | undefined {
    const key = groupKey(ids);
    const d = this.deps.store.decisions.list({ kind: "conflict", subject: key }).at(-1);
    const order = d?.data.order;
    if (!Array.isArray(order) || order.length !== ids.length) return undefined;
    return order.every((x) => typeof x === "string" && ids.includes(x))
      ? (order as string[])
      : undefined;
  }
}

export const describeRank = (r: RankedCharter): string =>
  `${oneLine(r.charter.title, 60)}: priority ${r.priority}${r.agedSteps ? ` aged to ${r.effective}` : ""}${r.tied ? " (tied)" : ""}`;
