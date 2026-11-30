import {
  CLEAN_TAINT,
  type ApprovalCard,
  type ApprovalPort,
  type AuditPort,
  type NewApprovalCard,
} from "@hades/schemas";
import {
  DEPARTMENTS,
  DEPARTMENT_IDS,
  MemoryOrgStore,
  RoleRegistry,
  SOP_STAGES,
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
import { beforeAll, describe, expect, it } from "vitest";
import { installPacks, loadAllPacks, type LoadedPack } from "../src/index";

/**
 * Each shipped SOP is run through the real SOP engine with a scripted executor: no model, no
 * network, a fake clock. This shows the definitions load, resolve, pick the roles they name and
 * enforce the evidence they add. It tests the machinery, not how well a model would do the work.
 */

let packs: LoadedPack[];
beforeAll(async () => {
  packs = await loadAllPacks();
});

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

/** Passes every stage with exactly the evidence its gate asks for, or the kinds `only` names for one stage. */
class Scripted implements StageExecutor {
  readonly calls: StageRequest[] = [];
  constructor(
    private readonly defs: SopRegistry,
    private readonly only?: { stage: string; kinds: EvidenceKind[] },
  ) {}
  async execute(req: StageRequest): Promise<StageExecution> {
    this.calls.push(req);
    const dept = req.ticket.department;
    const def = this.defs.resolve(dept, req.ticket.taskType);
    const extra = def?.stages[req.stage]?.requires ?? [];
    const kinds =
      this.only?.stage === req.stage
        ? this.only.kinds
        : stageGates(req.stage, dept, extra).map(
            (anyOf) => anyOf.find((k) => k !== "approval") ?? anyOf[0]!,
          );
    const evidence = kinds.map((kind, i) => ({
      kind,
      ref: `${req.stage}-${i}`,
      summary: `${req.stage} evidence ${i}`,
    }));
    const report = { verdict: "pass", evidence, findings: [], lessons: [], breaches: [] };
    return {
      runId: req.runId,
      outcome: "success",
      finalText: `Done.\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\``,
      costMicros: 0,
      taint: CLEAN_TAINT,
    };
  }
}

async function runSop(
  sop: SopDefinition,
  taskType: string,
  executor: (d: SopRegistry) => Scripted,
  opts: { veto?: boolean } = {},
) {
  const roles = new RoleRegistry();
  const definitions = new SopRegistry();
  await installPacks(packs, { roles, definitions });
  const approvals = new Approvals();
  let n = 0;
  const store = new MemoryOrgStore();
  const script = executor(definitions);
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
  const goal = await org.intake.submitGoal({
    text: "Fix the failing lint errors",
    source: "console",
  });
  const draft = await org.intake.proposeCharter(goal.id);
  const card = await org.intake.requestConfirmation(draft.id);
  approvals.decide(card.id);
  await org.applyDecision(card.id);
  const charter = store.charters.require(draft.id);
  const [first] = await decomposeCharter(org.deps, charter, store.goals.require(goal.id));
  const ticket = store.tickets.put({
    ...first!,
    department: sop.department,
    taskType,
    dependsOn: [],
  });
  org.budgets.allocate(sop.department, micros(usdDollars(100)));
  const preferred = SOP_STAGES.flatMap((s) => sop.stages[s]?.roles ?? []);
  const { team, members } = await org.hr.formTeam({
    department: sop.department,
    needs: [...new Set([...defaultNeeds(sop.department), ...preferred])],
    charterId: charter.id,
  });
  await org.sop.start(ticket.id, team.id);
  let vetoed: { blocked: string; calls: number } | undefined;
  if (opts.veto) {
    // A member of the department raises a veto; the run must stop until the user overrides it.
    const veto = await org.vetoes.raise({
      ticketId: ticket.id,
      employeeId: members[0]!.id,
      reason: "a blocking finding is open",
    });
    const blocked = await org.sop.run(ticket.id);
    vetoed = { blocked: blocked.status, calls: script.calls.length };
    const card = await org.vetoes.requestOverride(veto.id);
    approvals.decide(card.id);
    await org.applyDecision(card.id);
  }
  const state = await org.sop.run(ticket.id);
  return { state, script, members, vetoed };
}

const cases = () =>
  packs.flatMap((p) =>
    p.sops.flatMap((sop) =>
      sop.taskTypes.map((t) => ({
        sop,
        taskType: t === "*" ? `${sop.department}.general` : t,
        label: `${sop.id} for ${t === "*" ? `${sop.department}.general` : t}`,
      })),
    ),
  );

describe("shipped SOPs through the SOP engine", () => {
  it("every SOP runs brief to retro on a scripted team and completes", async () => {
    for (const c of cases()) {
      const { state } = await runSop(c.sop, c.taskType, (d) => new Scripted(d));
      expect(state.definitionId, c.label).toBe(c.sop.id);
      expect(state.status, c.label).toBe("completed");
      const passed = state.history.filter((h) => h.outcome === "pass").map((h) => h.stage);
      expect(passed, c.label).toEqual([...SOP_STAGES]);
    }
  });

  it("each stage is run by a role the SOP names, when the team has one", async () => {
    for (const c of cases()) {
      const { state, members } = await runSop(c.sop, c.taskType, (d) => new Scripted(d));
      const onTeam = new Set(members.map((m) => m.roleId));
      for (const stage of SOP_STAGES) {
        const want = (c.sop.stages[stage]?.roles ?? []).filter((r) => onTeam.has(r));
        const ran = state.history.find((h) => h.stage === stage && h.outcome === "pass");
        if (want.length > 0)
          expect(want, `${c.label} ${stage} ran as ${ran?.roleId}`).toContain(ran?.roleId);
      }
    }
  });

  it("the evidence a pack adds is enforced: without it the stage does not pass", async () => {
    let tried = 0;
    for (const p of packs) {
      for (const sop of p.sops) {
        for (const stage of SOP_STAGES) {
          for (const extra of sop.stages[stage]?.requires ?? []) {
            // Evidence that meets the built-in gate while avoiding every kind the extra needs.
            const kinds = stageGates(stage, sop.department).map((anyOf) =>
              anyOf.find((k) => k !== "approval" && !extra.includes(k)),
            );
            if (kinds.some((k) => k === undefined)) continue;
            const taskType =
              sop.taskTypes[0] === "*" ? `${sop.department}.general` : sop.taskTypes[0]!;
            const { state } = await runSop(
              sop,
              taskType,
              (d) => new Scripted(d, { stage, kinds: kinds as EvidenceKind[] }),
            );
            const attempt = state.history.find((h) => h.stage === stage);
            expect(attempt?.outcome, `${sop.id} ${stage} needs ${extra.join("|")}`).toBe(
              "missing-evidence",
            );
            expect(state.status, sop.id).not.toBe("completed");
            tried++;
            break;
          }
        }
      }
    }
    expect(tried).toBeGreaterThan(0);
  });

  it("a veto stops every SOP of a department that holds one until the user overrides it", async () => {
    const holders = cases().filter((c) => DEPARTMENTS[c.sop.department].hasVeto);
    expect(holders.length).toBeGreaterThan(0);
    for (const c of holders) {
      const { state, vetoed } = await runSop(c.sop, c.taskType, (d) => new Scripted(d), {
        veto: true,
      });
      expect(vetoed, c.label).toEqual({ blocked: "blocked-veto", calls: 0 });
      expect(state.status, c.label).toBe("completed");
    }
  });
});
