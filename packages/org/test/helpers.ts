import type {
  AgentRunnerPort,
  ApprovalCard,
  ApprovalPort,
  AuditPort,
  ClockPort,
  IdPort,
  ModelPort,
  NewApprovalCard,
  Receipt,
  RunInput,
  RunResult,
  TokenIssuerPort,
  TokenRequest,
} from "@hades/schemas";
import { CLEAN_TAINT } from "@hades/schemas";
import type { OrgDeps } from "../src/context";
import { MemoryOrgStore } from "../src/store/memory";
import type { OrgStore } from "../src/store/types";

export class FakeClock implements ClockPort {
  constructor(private t = Date.parse("2026-06-01T09:00:00.000Z")) {}
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

export class SeqIds implements IdPort {
  private n = 0;
  next(prefix: string): string {
    this.n += 1;
    return `${prefix}_${String(this.n).padStart(6, "0")}`;
  }
}

/** Approval port fake: cards stay pending until a test decides them, as the console would. */
export class FakeApprovals implements ApprovalPort {
  readonly cards = new Map<string, ApprovalCard>();
  readonly requested: NewApprovalCard[] = [];
  private n = 0;
  constructor(private readonly clock: ClockPort) {}

  async request(card: NewApprovalCard): Promise<ApprovalCard> {
    this.requested.push(card);
    this.n += 1;
    const full: ApprovalCard = {
      ...card,
      id: `card_${String(this.n).padStart(4, "0")}`,
      status: "pending",
      createdAt: this.clock.now().toISOString(),
    };
    this.cards.set(full.id, full);
    return structuredClone(full);
  }
  async get(id: string): Promise<ApprovalCard | undefined> {
    const c = this.cards.get(id);
    return c ? structuredClone(c) : undefined;
  }
  async list(filter?: { status?: ApprovalCard["status"] }): Promise<ApprovalCard[]> {
    return [...this.cards.values()].filter((c) => !filter?.status || c.status === filter.status);
  }
  async wait(id: string): Promise<ApprovalCard> {
    const c = this.cards.get(id);
    if (!c) throw new Error("no card");
    return structuredClone(c);
  }
  async redeem(): Promise<Receipt> {
    throw new Error("org never redeems receipts");
  }

  /** What the console does after a presence check. */
  decide(id: string, status: "approved" | "denied", by = "user"): void {
    const c = this.cards.get(id)!;
    this.cards.set(id, {
      ...c,
      status,
      decidedBy: by,
      decidedAt: this.clock.now().toISOString(),
    });
  }
  /** Tamper helper: what a forged/hijacked path might try. */
  forceStatus(id: string, patch: Partial<ApprovalCard>): void {
    this.cards.set(id, { ...this.cards.get(id)!, ...patch });
  }
  last(): ApprovalCard {
    return [...this.cards.values()].at(-1)!;
  }
}

export class FakeAudit implements AuditPort {
  readonly entries: { actor: string; action: string; subject?: string; data?: unknown }[] = [];
  async append(entry: {
    actor: string;
    action: string;
    subject?: string;
    data?: Record<string, unknown>;
  }) {
    this.entries.push(entry);
    return {
      seq: this.entries.length,
      ts: new Date(0).toISOString(),
      actor: entry.actor,
      action: entry.action,
      subject: entry.subject,
      data: entry.data ?? {},
      prevHash: "0".repeat(64),
      hash: "1".repeat(64),
    };
  }
}

export class FakeTokens implements TokenIssuerPort {
  readonly issued: TokenRequest[] = [];
  readonly revoked: string[] = [];
  async issue(req: TokenRequest) {
    this.issued.push(req);
    return {
      token: `tok_${this.issued.length}`,
      claims: {
        jti: `jti_${this.issued.length}`,
        sub: req.runId,
        employeeId: req.employeeId,
        ticketId: req.ticketId,
        grants: [],
        budget: req.budget ?? {},
        taint: req.taint,
        iat: new Date(0).toISOString(),
        exp: new Date(1000).toISOString(),
        kid: "k",
      },
    };
  }
  async revoke(jti: string): Promise<void> {
    this.revoked.push(jti);
  }
  async killAll(): Promise<void> {}
}

export type ScriptedReply = Partial<RunResult> & { finalText?: string };
export type ScriptFn = (input: RunInput, call: number) => ScriptedReply | Promise<ScriptedReply>;

/** Scripted runner: replies come from a function so tests can script per stage and per call. */
export class ScriptedRunner implements AgentRunnerPort {
  readonly calls: RunInput[] = [];
  constructor(private readonly script: ScriptFn) {}
  async run(input: RunInput): Promise<RunResult> {
    this.calls.push(input);
    const r = await this.script(input, this.calls.length);
    return {
      runId: input.runId,
      outcome: "success",
      finalText: "",
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      costUsdMicros: 1000,
      turns: 1,
      taint: CLEAN_TAINT,
      ...r,
    };
  }
}

export const scriptedModel = (reply: string | (() => string)): ModelPort => ({
  async complete(req) {
    const text = typeof reply === "function" ? reply() : reply;
    return {
      model: req.model,
      message: { role: "assistant", content: [{ type: "text", text }] },
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    };
  },
});

export interface Rig {
  deps: OrgDeps;
  store: OrgStore;
  clock: FakeClock;
  ids: SeqIds;
  approvals: FakeApprovals;
  audit: FakeAudit;
  tokens: FakeTokens;
}

export function makeRig(over: Partial<OrgDeps> = {}, store: OrgStore = new MemoryOrgStore()): Rig {
  const clock = new FakeClock();
  const ids = new SeqIds();
  const approvals = new FakeApprovals(clock);
  const audit = new FakeAudit();
  const tokens = new FakeTokens();
  const deps: OrgDeps = { store, clock, ids, approvals, audit, tokens, ...over };
  return { deps, store, clock, ids, approvals, audit, tokens };
}
