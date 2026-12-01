import {
  CLEAN_TAINT,
  type ApprovalCard,
  type ActionClass,
  type ApprovalPort,
  type AuditPort,
  type Grant,
  type NewApprovalCard,
} from "@hades/schemas";
import {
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
import { installPacks, type LoadedPack } from "../src/index";

/**
 * A scripted run of one pack SOP through the real SOP engine: a real org, a fake clock, sequential
 * ids and an executor that is a function. No model and no network. Used by the tests of the packs
 * that add rules the generic engine tests cannot know about (a failing risk desk, a missing record).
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

export interface StageScript {
  /** Evidence kinds a stage reports. By default one kind per gate: exactly what the gate asks for. */
  kinds?: (req: StageRequest, gates: EvidenceKind[]) => EvidenceKind[];
  /** The verdict of an attempt. Default: pass. */
  verdict?: (req: StageRequest) => "pass" | "fail";
  /** The `ref` of the evidence at position `i`. Default: `<stage>-<i>`. */
  ref?: (req: StageRequest, kind: EvidenceKind, i: number) => string;
}

export interface Call {
  stage: string;
  roleId: string;
  fixRound: number;
  instructions: string | undefined;
}

class Scripted implements StageExecutor {
  readonly calls: Call[] = [];
  constructor(
    private readonly defs: SopRegistry,
    private readonly script: StageScript,
  ) {}
  async execute(req: StageRequest): Promise<StageExecution> {
    this.calls.push({
      stage: req.stage,
      roleId: req.employee.roleId,
      fixRound: req.fixRound,
      instructions: req.extraInstructions,
    });
    const dept = req.ticket.department;
    const def = this.defs.resolve(dept, req.ticket.taskType);
    const extra = def?.stages[req.stage]?.requires ?? [];
    const gates = stageGates(req.stage, dept, extra).map(
      (anyOf) => anyOf.find((k) => k !== "approval") ?? anyOf[0]!,
    );
    const kinds = this.script.kinds ? this.script.kinds(req, gates) : gates;
    const verdict = this.script.verdict?.(req) ?? "pass";
    const evidence = kinds.map((kind, i) => ({
      kind,
      ref: this.script.ref?.(req, kind, i) ?? `${req.stage}-${i}`,
      summary: `${req.stage} evidence ${i}`,
    }));
    const report = {
      verdict,
      evidence,
      findings: verdict === "fail" ? [`${req.stage} found a problem`] : [],
      lessons: [],
      breaches: [],
    };
    return {
      runId: req.runId,
      outcome: "success",
      finalText: `Done.\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\``,
      costMicros: 0,
      taint: CLEAN_TAINT,
    };
  }
}

/** Run `sop` for `taskType` on a freshly hired team until it completes, stops or escalates. */
export async function runPackSop(
  packs: readonly LoadedPack[],
  sop: SopDefinition,
  taskType: string,
  script: StageScript = {},
) {
  const roles = new RoleRegistry();
  const definitions = new SopRegistry();
  await installPacks([...packs], { roles, definitions });
  let n = 0;
  const approvals = new Approvals();
  const store = new MemoryOrgStore();
  const executor = new Scripted(definitions, script);
  const org = createOrg(
    {
      store,
      clock: { now: () => new Date("2026-06-01T09:00:00Z") },
      ids: { next: (p: string) => `${p}_${++n}` },
      approvals,
      audit,
    },
    { roles, definitions, executor, available: DEPARTMENT_IDS },
  );
  const goal = await org.intake.submitGoal({
    text: "Fix the failing lint errors",
    source: "console",
  });
  const draft = await org.intake.proposeCharter(goal.id);
  const card = await org.intake.requestConfirmation(draft.id);
  // The charter is the user's to confirm: the test plays the user, as the engine tests do.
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
  const state = await org.sop.run(ticket.id);
  return { state, calls: executor.calls, members };
}

/** A grant as the loader's ceiling check takes it. */
export const grant = (tool: string, ...classes: ActionClass[]): Grant => ({
  tool,
  classes,
  constraints: {},
});
