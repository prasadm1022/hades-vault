/**
 * Turns changes in the company's tables into the deltas the console consumes.
 *
 * The boot payload is a projection of current state; everything after it must be a change. This
 * watcher holds the last projected value of each entity and appends exactly the events a change
 * justifies. It is the only writer of seat/ticket/goal/envelope deltas, so ordering and ids stay
 * consistent between boots and streams.
 *
 * Approvals are the exception: the boot payload has no approvals array, so a card that existed
 * before a console booted must still reach it. Every snapshot replays the pending queue after its
 * own cursor (`replayPending`), and the poller emits cards created later. The queue is always the
 * truth, so a replay is never invented.
 */
import type { ApprovalCard } from "@hades/schemas";
import type { Id } from "./events";
import { Projection, type OrgTables } from "./projection";
import type { TraceBus } from "./bus";
import { consoleDeptId } from "./departments";
import { hostMetrics } from "./host";

export interface ApprovalReader {
  list(filter?: {
    status?: "pending" | "approved" | "denied" | "expired" | "consumed";
  }): Promise<ApprovalCard[]>;
}

export interface WatcherDeps {
  bus: TraceBus;
  tables: () => OrgTables;
  now: () => Date;
  approvals?: ApprovalReader | undefined;
  pollMs?: number;
  metricsMs?: number;
  /** Injected for tests: the host probe. */
  metrics?: (() => object | undefined) | undefined;
}

interface SeatSnap {
  status: string;
  activity: string;
}
interface TicketSnap {
  state: string;
  assignee: string;
  attempt: number;
  evidence: boolean;
}
interface GoalSnap {
  progress: number;
  state: string;
  spentUsd: number;
}

const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-9;

/** The console's approval card, from the vault's restated card. */
export const consoleApproval = (
  card: ApprovalCard,
  deptOf: (card: ApprovalCard) => string,
): Record<string, unknown> => {
  const kind = ((): string => {
    if (card.kind === "reserved-action" && card.actionClass) {
      switch (card.actionClass) {
        case "money":
          return "money";
        case "trading":
          return "trade";
        case "credential":
          return "credential";
        case "publish":
          return "publish";
        case "irreversible":
          return "destructive";
        case "cloud-resource":
          return "deploy";
        default:
          return "policy";
      }
    }
    if (card.kind === "budget") return "money";
    if (card.kind === "credential") return "credential";
    return "policy";
  })();
  const high = kind === "destructive" || kind === "trade" || kind === "credential";
  // The money a card commits, whichever fact the org wrote it in: a spend is `usd` or `amount`, and
  // a budget increase is `increase`. The console uses this to decide whether the card is the CEO's
  // to sign, so a missing number would silently park a material commitment below the line.
  const raw = card.facts.usd ?? card.facts.amount ?? card.facts.increase;
  const usd = raw === undefined ? Number.NaN : Number(raw.replace(/[^0-9.-]/g, ""));
  return {
    id: card.id,
    kind,
    subject: card.title,
    detail: card.summary,
    ...(Number.isFinite(usd) && usd > 0 ? { usd } : {}),
    risk: high ? "high" : "medium",
    createdAt: Date.parse(card.createdAt) || 0,
    expiresAt: Date.parse(card.expiresAt) || 0,
    state: card.status === "consumed" ? "approved" : card.status,
    seatId: typeof card.facts.employee === "string" ? card.facts.employee : card.requestedBy,
    deptId: deptOf(card),
    ...(card.requires.secondApprover ? { critical: true } : {}),
    ...(card.decidedBy ? { decidedBy: card.decidedBy } : {}),
    restatedFrom: card.tool ?? `vault.approvals/${card.id}`,
  };
};

export class CompanyWatcher {
  private readonly bus: TraceBus;
  private readonly deps: WatcherDeps;
  private readonly seats = new Map<Id, SeatSnap>();
  private readonly tickets = new Map<Id, TicketSnap>();
  private readonly goals = new Map<Id, GoalSnap>();
  private readonly envelopes = new Map<Id, number>();
  private readonly known: Map<string, string>;
  private halted = false;
  private timers: NodeJS.Timeout[] = [];
  private syncing = false;

  constructor(deps: WatcherDeps) {
    this.bus = deps.bus;
    this.deps = deps;
    this.known = new Map();
  }

  /** Take the baseline without emitting: everything already in a boot is not a delta. */
  start(): void {
    this.sync(true);
    void this.initApprovals();
    const poll = this.deps.pollMs ?? 1000;
    this.timers.push(setInterval(() => this.sync(false), poll));
    const metrics = this.deps.metrics ?? defaultMetrics;
    this.timers.push(
      setInterval(() => {
        const m = metrics();
        if (m) this.bus.append({ t: "host.metrics", ...m });
      }, this.deps.metricsMs ?? 5000),
    );
    for (const t of this.timers) t.unref?.();
    if (this.deps.approvals) {
      const loop = setInterval(() => void this.pollApprovals(), poll);
      loop.unref?.();
      this.timers.push(loop);
    }
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  isHalted(): boolean {
    return this.halted;
  }

  /** HALT from the operator: every occupied seat is blocked, and no delta may lift it. */
  halt(): void {
    this.halted = true;
    this.sync(false);
  }

  /**
   * Re-emit the cards still waiting, after a snapshot's cursor. The boot payload has no approvals
   * array, so this is how a console that starts late learns what is on its desk.
   */
  async replayPending(): Promise<void> {
    if (!this.deps.approvals) return;
    let cards: ApprovalCard[];
    try {
      cards = await this.deps.approvals.list({ status: "pending" });
    } catch {
      return;
    }
    for (const card of cards) {
      this.known.set(card.id, "pending");
      this.emitCreated(card);
    }
  }

  /** The operator is about to write the resolution itself; do not echo it twice. */
  noteResolved(cardId: string, status: string): void {
    this.known.set(cardId, status);
  }

  /** One synchronous pass, exposed for the operator and for tests. */
  sync(baseline: boolean): void {
    if (this.syncing) return;
    this.syncing = true;
    try {
      const now = this.deps.now();
      let tables: OrgTables;
      try {
        tables = this.deps.tables();
      } catch {
        return;
      }
      const p = new Projection(tables);
      this.syncSeats(p, baseline);
      this.syncTickets(p, baseline);
      this.syncEnvelopes(p, baseline);
      this.syncGoals(p, now, baseline);
    } finally {
      this.syncing = false;
    }
  }

  private syncSeats(p: Projection, baseline: boolean): void {
    for (const seat of p.seats()) {
      const status = this.halted && seat.status !== "idle" ? "blocked" : seat.status;
      const activity =
        this.halted && seat.status !== "idle" ? "company halted" : (seat.activity ?? "");
      const prev = this.seats.get(seat.id);
      this.seats.set(seat.id, { status, activity });
      // A seat hired after the baseline has no previous value: the boot that went out earlier
      // described the roster as it was then, so this first delta is the only thing that can tell a
      // client the seat exists and what it is doing. A client that has not seen the hire is simply
      // forwarded a fresh snapshot on its next boot; nothing is invented here.
      if (baseline) continue;
      if (prev && prev.status === status && prev.activity === activity) continue;
      this.bus.append({
        t: "seat.status",
        seatId: seat.id,
        status,
        ...(activity ? { activity } : {}),
      });
    }
  }

  private syncTickets(p: Projection, baseline: boolean): void {
    for (const ticket of p.tickets()) {
      const prev = this.tickets.get(ticket.id);
      this.tickets.set(ticket.id, {
        state: ticket.state,
        assignee: ticket.assignee ?? "",
        attempt: ticket.attempt,
        evidence: ticket.evidence,
      });
      if (baseline) continue;
      if (!prev) {
        this.bus.append({ t: "ticket.created", ticket });
        continue;
      }
      if (prev.assignee !== (ticket.assignee ?? "") && ticket.assignee) {
        this.bus.append({ t: "ticket.assign", ticketId: ticket.id, seatId: ticket.assignee });
      }
      if (prev.state !== ticket.state) {
        this.bus.append({
          t: "ticket.state",
          ticketId: ticket.id,
          state: ticket.state,
          attempt: ticket.attempt,
          evidence: ticket.evidence,
        });
      }
    }
  }

  private syncEnvelopes(p: Projection, baseline: boolean): void {
    for (const env of p.envelopes()) {
      const prev = this.envelopes.get(env.id);
      this.envelopes.set(env.id, env.llmUsd);
      if (baseline || prev === undefined) continue;
      if (!env.deptId) continue; // the console spends per department
      const delta = env.llmUsd - prev;
      if (delta > 1e-9) {
        this.bus.append({ t: "envelope.spend", deptId: env.deptId, dim: "llm_usd", amount: delta });
      }
    }
  }

  private syncGoals(p: Projection, now: Date, baseline: boolean): void {
    for (const goal of p.goals(now)) {
      const prev = this.goals.get(goal.id);
      this.goals.set(goal.id, {
        progress: goal.progress,
        state: goal.state,
        spentUsd: goal.spentUsd,
      });
      if (baseline || !prev) continue;
      if (!near(prev.progress, goal.progress) || prev.state !== goal.state) {
        this.bus.append({
          t: "goal.progress",
          goalId: goal.id,
          progress: goal.progress,
          state: goal.state,
          spentUsd: goal.spentUsd,
        });
      }
    }
  }

  private async initApprovals(): Promise<void> {
    if (!this.deps.approvals) return;
    try {
      const cards = await this.deps.approvals.list();
      for (const card of cards) if (!this.known.has(card.id)) this.known.set(card.id, card.status);
    } catch {
      // vaultd may still be waking; the snapshot replay is authoritative anyway
    }
  }

  private async pollApprovals(): Promise<void> {
    const approvals = this.deps.approvals;
    if (!approvals) return;
    let cards: ApprovalCard[];
    try {
      cards = await approvals.list();
    } catch {
      return;
    }
    for (const card of cards) {
      const prev = this.known.get(card.id);
      if (prev === undefined) {
        this.known.set(card.id, card.status);
        if (card.status === "pending") this.emitCreated(card);
        continue;
      }
      if (prev === "pending" && card.status !== "pending") {
        this.known.set(card.id, card.status);
        this.emitResolved(card);
      } else if (prev !== card.status) {
        this.known.set(card.id, card.status);
      }
    }
  }

  private emitCreated(card: ApprovalCard): void {
    this.bus.append({
      t: "approval.created",
      approval: consoleApproval(card, (c) => consoleDeptId(deptOfCard(c))),
    });
  }

  private emitResolved(card: ApprovalCard): void {
    this.bus.append({
      t: "approval.resolved",
      approvalId: card.id,
      state:
        card.status === "consumed"
          ? "approved"
          : (card.status as "approved" | "denied" | "expired"),
      ...(card.decidedBy ? { by: card.decidedBy } : { by: "vault" }),
    });
  }
}

/** A card's department, from the facts the vault restated; the executive office otherwise. */
function deptOfCard(card: ApprovalCard): string {
  const raw = card.facts.department;
  if (typeof raw === "string" && raw.length > 0) return raw;
  return "exec";
}

function defaultMetrics(): object | undefined {
  try {
    return hostMetrics();
  } catch {
    return undefined;
  }
}
