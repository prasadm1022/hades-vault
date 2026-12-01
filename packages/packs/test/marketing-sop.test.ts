import { join } from "node:path";
import {
  CLEAN_TAINT,
  hashArgs,
  type ApprovalCard,
  type ApprovalPort,
  type AuditPort,
  type NewApprovalCard,
} from "@hades/schemas";
import {
  DEPARTMENT_IDS,
  MemoryOrgStore,
  RoleRegistry,
  SopRegistry,
  createOrg,
  decomposeCharter,
  defaultNeeds,
  micros,
  stageGates,
  usdDollars,
  type EvidenceKind,
  type SopDefinition,
  type StageExecution,
  type StageExecutor,
  type StageRequest,
} from "@hades/org";
import { describe, expect, it } from "vitest";
import {
  ConsentRegistry,
  LegalApprovalLedger,
  PACKS_ROOT,
  SendGate,
  installPacks,
  legalApprovalIdFromRef,
  loadPack,
} from "../src/index";
import { FakeAudit, TestClock } from "./compliance-helpers";

/**
 * The marketing SOPs through the real SOP engine with a scripted executor: no model, no network,
 * a fake clock. They show the ticket cannot reach `deliver` without the legal-approval citation,
 * that a publish waits for a human's card, and how the SOP gate and the send gate fit together.
 * The scripted executor stands in for a model, so none of this says how well a model would do.
 */

class Approvals implements ApprovalPort {
  readonly cards = new Map<string, ApprovalCard>();
  async request(card: NewApprovalCard): Promise<ApprovalCard> {
    const full = {
      ...card,
      id: `card_${this.cards.size + 1}`,
      status: "pending" as const,
      createdAt: new Date(0).toISOString(),
    };
    this.cards.set(full.id, full);
    return structuredClone(full);
  }
  async get(id: string) {
    return structuredClone(this.cards.get(id));
  }
  async list() {
    return [...this.cards.values()];
  }
  async wait(id: string): Promise<ApprovalCard> {
    return structuredClone(this.cards.get(id)!);
  }
  async redeem(): Promise<never> {
    throw new Error("org never redeems receipts");
  }
  decide(id: string): void {
    const c = this.cards.get(id)!;
    this.cards.set(id, { ...c, status: "approved", decidedBy: "user", decidedAt: c.createdAt });
  }
}

const audit: AuditPort = {
  async append(e) {
    return {
      seq: 1,
      ts: new Date(0).toISOString(),
      actor: e.actor,
      action: e.action,
      subject: e.subject,
      data: e.data ?? {},
      prevHash: "0".repeat(64),
      hash: "1".repeat(64),
    };
  },
};

interface Options {
  /** Evidence refs by kind for a stage; the default meets exactly the stage's gate. */
  withoutLegalAtReview?: boolean;
  withoutLegalAtDeliver?: boolean;
  legalRef?: string;
  /** Stop the deliver stage for a publish card until a human approves it. */
  stopForCard?: boolean;
  /** Called at deliver; false makes the attempt a failure, the way a refusing send tool would. */
  atDeliver?: (legalApprovalId: string | undefined) => Promise<boolean>;
}

class Script implements StageExecutor {
  readonly calls: { stage: string; approvedCardIds: readonly string[] }[] = [];
  private legalId: string | undefined;
  constructor(
    private readonly def: SopDefinition,
    private readonly approvals: Approvals,
    private readonly o: Options,
  ) {}

  async execute(req: StageRequest): Promise<StageExecution> {
    this.calls.push({ stage: req.stage, approvedCardIds: req.approvedCardIds });
    const base = { runId: req.runId, costMicros: 0, taint: CLEAN_TAINT };
    if (this.o.stopForCard && req.stage === "deliver" && req.approvedCardIds.length === 0) {
      const args = { channel: "blog", text: "the reviewed text" };
      const card = await this.approvals.request({
        kind: "reserved-action",
        actionClass: "publish",
        title: "Publish the launch post",
        summary: "One blog post, exactly the reviewed text.",
        facts: {},
        tool: "publish.blog.post",
        argsHash: hashArgs("publish.blog.post", args),
        requestedBy: req.employee.id,
        ticketId: req.ticket.id,
        requires: { stepUp: false, secondApprover: false },
        expiresAt: "2026-06-02T09:00:00.000Z",
      });
      return { ...base, outcome: "needs-approval", finalText: "Stopped.", pendingCardId: card.id };
    }
    const kinds = stageGates(
      req.stage,
      "marketing",
      this.def.stages[req.stage]?.requires ?? [],
    ).map((anyOf) => anyOf[0] as EvidenceKind);
    const skipLegal =
      (req.stage === "review" && this.o.withoutLegalAtReview) ||
      (req.stage === "deliver" && this.o.withoutLegalAtDeliver);
    const ref = this.o.legalRef ?? "legal-approval:legal_1";
    const evidence = kinds
      .filter((k) => !(skipLegal && k === "citation"))
      .map((kind, i) => ({
        kind,
        ref: kind === "citation" ? ref : `${req.stage}-${i}`,
        summary: `${req.stage} evidence ${i}`,
      }));
    if (req.stage === "review") this.legalId = legalApprovalIdFromRef(ref);
    if (req.stage === "deliver" && this.o.atDeliver && !(await this.o.atDeliver(this.legalId))) {
      return { ...base, outcome: "failure", finalText: "The send gate refused every recipient." };
    }
    const report = { verdict: "pass", evidence, findings: [], lessons: [], breaches: [] };
    return {
      ...base,
      outcome: "success",
      finalText: `Done.\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\``,
    };
  }
}

async function start(sopId: string, taskType: string, o: Options = {}) {
  const pack = await loadPack(join(PACKS_ROOT, "marketing"));
  const sop = pack.sops.find((s) => s.id === sopId)!;
  const roles = new RoleRegistry();
  const definitions = new SopRegistry();
  await installPacks([pack], { roles, definitions });
  const approvals = new Approvals();
  const script = new Script(sop, approvals, o);
  let n = 0;
  const store = new MemoryOrgStore();
  const org = createOrg(
    {
      store,
      clock: { now: () => new Date("2026-06-01T09:00:00Z") },
      ids: { next: (p: string) => `${p}_${++n}` },
      approvals,
      audit,
    },
    { roles, definitions, executor: script, available: DEPARTMENT_IDS },
  );
  const goal = await org.intake.submitGoal({ text: "Announce the launch", source: "console" });
  const draft = await org.intake.proposeCharter(goal.id);
  const card = await org.intake.requestConfirmation(draft.id);
  approvals.decide(card.id);
  await org.applyDecision(card.id);
  const charter = store.charters.require(draft.id);
  const [first] = await decomposeCharter(org.deps, charter, store.goals.require(goal.id));
  const ticket = store.tickets.put({ ...first!, department: "marketing", taskType, dependsOn: [] });
  org.budgets.allocate("marketing", micros(usdDollars(100)));
  const { team } = await org.hr.formTeam({
    department: "marketing",
    needs: [...new Set([...defaultNeeds("marketing"), "marketer", "reviewer"])],
    charterId: charter.id,
  });
  await org.sop.start(ticket.id, team.id);
  return { org, ticket, approvals, script };
}

const SOPS = [
  ["content-publish", "marketing.content"],
  ["email-campaign", "marketing.campaign"],
] as const;
const stagesRun = (s: Script) => s.calls.map((c) => c.stage);

describe.each(SOPS)("%s needs the legal-approval citation to reach deliver", (id, taskType) => {
  it("with it, the ticket goes review, then deliver, and completes", async () => {
    const { org, ticket, script } = await start(id, taskType);
    const state = await org.sop.run(ticket.id);
    expect(state.status).toBe("completed");
    const ran = stagesRun(script);
    expect(ran.indexOf("review")).toBeGreaterThan(-1);
    expect(ran.indexOf("deliver")).toBeGreaterThan(ran.indexOf("review"));
  });

  it("without it, review fails for missing evidence and deliver never runs", async () => {
    const { org, ticket, script } = await start(id, taskType, { withoutLegalAtReview: true });
    const state = await org.sop.run(ticket.id);
    expect(state.status).not.toBe("completed");
    expect(stagesRun(script)).not.toContain("deliver");
    const review = state.history.find((h) => h.stage === "review");
    expect(review?.outcome).toBe("missing-evidence");
  });

  it("a delivery report that drops it does not pass either", async () => {
    const { org, ticket, script } = await start(id, taskType, { withoutLegalAtDeliver: true });
    const state = await org.sop.run(ticket.id);
    expect(state.status).not.toBe("completed");
    expect(stagesRun(script)).toContain("deliver");
    expect(state.history.find((h) => h.stage === "deliver")?.outcome).toBe("missing-evidence");
  });
});

describe("a publish waits for a human's card", () => {
  it("the deliver stage stops on the card, stays stopped while it is pending and finishes after a person approves", async () => {
    const { org, ticket, approvals, script } = await start("content-publish", "marketing.content", {
      stopForCard: true,
    });
    const stopped = await org.sop.run(ticket.id);
    expect(stopped.status).toBe("awaiting-approval");
    expect(stagesRun(script).at(-1)).toBe("deliver");
    const callsWhilePending = script.calls.length;
    expect((await org.sop.run(ticket.id)).status).toBe("awaiting-approval");
    expect(script.calls.length).toBe(callsWhilePending);

    approvals.decide(stopped.pendingCardId!);
    const done = await org.sop.run(ticket.id);
    expect(done.status).toBe("completed");
    // The retry cites the card a human approved, which the engine recorded from the vault.
    const retry = script.calls.filter((c) => c.stage === "deliver").at(-1);
    expect(retry?.approvedCardIds).toEqual([stopped.pendingCardId]);
  });

  it("a card nobody decides is never treated as approval", async () => {
    const { org, ticket } = await start("content-publish", "marketing.content", {
      stopForCard: true,
    });
    await org.sop.run(ticket.id);
    for (let i = 0; i < 3; i++)
      expect((await org.sop.run(ticket.id)).status).toBe("awaiting-approval");
  });
});

describe("the SOP gate and the send gate together", () => {
  const HASH = "c".repeat(64);
  const campaign = {
    id: "camp_1",
    purpose: "newsletter",
    contentHash: HASH,
    requestedBy: "emp_marketer",
  };

  function sendGateFor(approved: boolean) {
    const clock = new TestClock("2026-06-01T12:00:00.000Z");
    const registry = new ConsentRegistry(clock);
    registry.recordConsent({
      id: "c1",
      recipient: "ann@example.com",
      channel: "email",
      purpose: "newsletter",
      source: "signup-form:footer",
      evidenceRef: "form-submission:abc",
      grantedAt: "2026-05-01T10:00:00.000Z",
      explicit: true,
    });
    const ledger = new LegalApprovalLedger();
    if (approved) {
      ledger.add({
        id: "legal_1",
        campaignId: "camp_1",
        contentHash: HASH,
        decision: "approved",
        approvedBy: "emp_counsel",
        at: "2026-05-30T09:00:00.000Z",
        expiresAt: "2026-07-01T00:00:00.000Z",
        evidenceRef: "doc:legal-review-1",
      });
    }
    return new SendGate({ registry, audit: new FakeAudit(), legal: ledger, clock });
  }

  const atDeliver = (gate: SendGate) => async (legalId: string | undefined) => {
    const r = await gate.checkList(["ann@example.com"], "email", {
      ...campaign,
      ...(legalId ? { legalApprovalId: legalId } : {}),
    });
    return r.allowed.length > 0;
  };

  it("a real approval record lets the send through and the ticket completes", async () => {
    const { org, ticket } = await start("email-campaign", "marketing.campaign", {
      atDeliver: atDeliver(sendGateFor(true)),
    });
    expect((await org.sop.run(ticket.id)).status).toBe("completed");
  });

  it("a citation that names no real record passes the SOP's evidence check but the send gate refuses it", async () => {
    // The engine only sees that a citation exists. The gate is what reads the record.
    const { org, ticket, script } = await start("email-campaign", "marketing.campaign", {
      legalRef: "legal-approval:legal_forged",
      atDeliver: atDeliver(sendGateFor(true)),
    });
    const state = await org.sop.run(ticket.id);
    expect(state.status).not.toBe("completed");
    expect(state.history.find((h) => h.stage === "review")?.outcome).toBe("pass");
    expect(
      state.history.filter((h) => h.stage === "deliver").every((h) => h.outcome !== "pass"),
    ).toBe(true);
    expect(stagesRun(script)).toContain("deliver");
  });

  it("no approval record at all means no send, whatever the evidence says", async () => {
    const { org, ticket } = await start("email-campaign", "marketing.campaign", {
      atDeliver: atDeliver(sendGateFor(false)),
    });
    expect((await org.sop.run(ticket.id)).status).not.toBe("completed");
  });
});
