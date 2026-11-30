import {
  MAX_FIX_ROUNDS,
  Taint,
  mergeTaint,
  sha256Hex,
  type Evidence,
  type Id,
  type SopStage,
} from "@hades/schemas";
import type { BudgetManager } from "./budget";
import { OrgCards, assertHumanDecision } from "./cards";
import { audit, logDecision, nowIso, type LessonCandidate, type OrgDeps } from "./context";
import { DEPARTMENTS } from "./departments";
import { fail } from "./errors";
import type { HumanResources } from "./hr";
import type { OrgTicket, SopHistoryEntry, SopRunState } from "./model";
import type { SopDefinition, SopRegistry } from "./sop-definition";
import type { StageExecution, StageExecutor } from "./sop-executor";
import {
  missingEvidence,
  nextStage,
  parseStageReport,
  pickStageEmployee,
  retryStage,
  type StageReport,
} from "./sop-stages";
import { oneLine, quoted } from "./text";
import type { VetoDesk } from "./veto";
import { formatUsd, usd } from "./money";

export const SOP_ESCALATION_TOOL = "org.sop.escalate";
/** What one stage attempt may spend, and what is reserved before it starts: USD 2. */
export const DEFAULT_STAGE_BUDGET_MICROS = 2_000_000n;
/** No run needs more steps than this; hitting it means a bug, so it throws instead of looping. */
const MAX_STEPS_PER_RUN = 100;

export interface SopEngineOptions {
  /** Runs one stage attempt. `AgentStageExecutor` in production, a scripted one in tests. */
  executor: StageExecutor;
  hr: HumanResources;
  vetoes: VetoDesk;
  /** Spend is checked against the department envelope before every attempt. Required: fail closed. */
  budgets: BudgetManager;
  /** Pack-provided SOP definitions. Without one, the built-in loop runs as is. */
  definitions?: SopRegistry;
  cards?: OrgCards;
  /** Reserved per attempt and passed to the run as its cost cap, in USD micro-dollars. */
  stageBudgetMicros?: bigint;
}

export interface StepResult {
  state: SopRunState;
  ticket: OrgTicket;
  /** The run was aborted from outside. Nothing was lost; looping again would not help. */
  interrupted: boolean;
}

/** Hash input of an escalation card: the run must not have moved on since the user was asked. */
const escalationArgs = (s: SopRunState): unknown => ({
  ticketId: s.ticketId,
  stage: s.stage,
  fixRounds: s.fixRounds,
  attempts: s.history.length,
  definitionId: s.definitionId ?? null,
});

const ticketStatusFor = (s: SopRunState): OrgTicket["status"] => {
  switch (s.status) {
    case "completed":
      return "done";
    case "blocked-veto":
    case "escalated":
      return "blocked";
    default:
      return s.stage === "review" ? "in-review" : "in-progress";
  }
};

const costOf = (exec: StageExecution): number =>
  Number.isFinite(exec.costMicros) && exec.costMicros > 0 ? Math.floor(exec.costMicros) : 0;

/** An executor that reports malformed taint is treated as having read untrusted content. */
const taintOf = (exec: StageExecution): Taint => {
  const parsed = Taint.safeParse(exec.taint);
  return parsed.success ? parsed.data : { tainted: true, sources: ["executor:unreadable-taint"] };
};

interface Judgement {
  outcome: SopHistoryEntry["outcome"];
  summary: string;
  findings: string[];
  evidence: Evidence[];
  lessons: string[];
  breaches: StageReport["breaches"];
  pendingCardId?: string;
  interrupted?: boolean;
  /** What the agent's own report said, when it gave one. Only this can count as a failed review. */
  verdict?: StageReport["verdict"];
}

const empty = (
  outcome: Judgement["outcome"],
  summary: string,
  findings: string[] = [],
): Judgement => ({
  outcome,
  summary,
  findings,
  evidence: [],
  lessons: [],
  breaches: [],
});

/**
 * What an attempt amounts to. The agent's report is a claim: it must parse, it must say pass, no
 * guardrail may be reported broken, and the evidence it lists for THIS attempt must meet the
 * stage's gate (the built-in one plus anything the SOP definition adds). Evidence of kind
 * `approval` is never taken from an agent; only the engine records approvals it saw in the vault.
 */
function judge(
  stage: SopStage,
  ticket: OrgTicket,
  def: SopDefinition | undefined,
  exec: StageExecution,
  at: string,
): Judgement {
  switch (exec.outcome) {
    case "needs-approval":
      return exec.pendingCardId
        ? {
            ...empty("needs-approval", `${stage} stopped for approval card ${exec.pendingCardId}`),
            pendingCardId: exec.pendingCardId,
          }
        : empty("error", `${stage} stopped for approval without naming a card`, [
            "the run stopped for approval but named no card",
          ]);
    case "aborted":
      return { ...empty("error", `${stage} run was aborted`), interrupted: true };
    case "error":
      return empty("error", `${stage} could not run`, [
        `executor error: ${oneLine(exec.error ?? "unknown", 160)}`,
      ]);
    case "failure":
      return empty("fail", `${stage} run ended in failure`, ["the run ended in failure"]);
    case "budget-exceeded":
      return empty("fail", `${stage} run hit its cost cap`, [
        "the run hit its cost cap; do less in one stage",
      ]);
    case "success":
      break;
  }
  const report = parseStageReport(exec.finalText);
  if (!report) {
    return empty("error", `${stage} ended without a valid report`, [
      "the final message had no valid closing JSON report",
    ]);
  }
  const evidence = report.evidence
    .filter((e) => e.kind !== "approval")
    .map((e): Evidence => ({ ...e, at }));
  const base = { evidence, lessons: report.lessons, breaches: report.breaches };
  if (report.breaches.length > 0) {
    return {
      ...base,
      outcome: "fail",
      summary: `${stage} reported a guardrail breach`,
      findings: report.breaches.map((b) => `guardrail breach: ${b.description}`),
    };
  }
  if (report.verdict === "fail") {
    const findings = report.findings.length
      ? report.findings
      : [`${stage} reported failure without findings`];
    return {
      ...base,
      outcome: "fail",
      summary: `${stage} failed: ${findings[0]}`,
      findings,
      verdict: "fail",
    };
  }
  const missing = missingEvidence(stage, ticket.department, evidence, def?.stages[stage]?.requires);
  if (missing.length > 0) {
    return {
      ...base,
      outcome: "missing-evidence",
      summary: `${stage} passed without its evidence`,
      findings: [
        `missing evidence: ${missing.map((anyOf) => anyOf.join(" or ")).join("; ")}`,
        ...report.findings,
      ],
      verdict: "pass",
    };
  }
  return { ...base, outcome: "pass", summary: `${stage} passed`, findings: [], verdict: "pass" };
}

/**
 * Runs a ticket through brief, plan, build, verify, review, deliver, retro. One call to `step` is
 * one stage attempt, and the run's state is written before the agent starts and after it ends, so
 * a crash leaves a `running` run that the next `step` re-runs at the same stage.
 *
 * - A stage advances only on a pass whose own evidence meets its gate.
 * - A failed attempt (fail verdict, missing evidence, no report, run failure) uses one fix round:
 *   verify and review send the work back to build, anything else retries in place. The attempt
 *   after the third fix round escalates to the user instead of retrying.
 * - Nothing runs while a veto is active, and a pass cannot carry the ticket into `deliver` while
 *   one is.
 * - Nothing runs without budget in the department envelope.
 * - A run that stops on a gateway card waits for a human; the engine never decides a card.
 */
export class SopEngine {
  private readonly cards: OrgCards;
  private readonly inFlight = new Set<string>();
  private readonly stageBudget: bigint;

  constructor(
    private readonly deps: OrgDeps,
    private readonly opts: SopEngineOptions,
  ) {
    this.cards = opts.cards ?? new OrgCards(deps);
    this.stageBudget = opts.stageBudgetMicros ?? DEFAULT_STAGE_BUDGET_MICROS;
    if (this.stageBudget <= 0n) fail("invalid-input", "the per-stage budget must be positive");
  }

  state(ticketId: Id): SopRunState | undefined {
    return this.deps.store.sopRuns.get(ticketId);
  }

  /** Open tickets of a charter whose dependencies are all done and that have not started. */
  startable(charterId: Id): OrgTicket[] {
    const tickets = this.deps.store.tickets.list({ charterId });
    const done = new Set(tickets.filter((t) => t.status === "done").map((t) => t.id));
    return tickets.filter(
      (t) =>
        t.status === "open" &&
        !this.deps.store.sopRuns.get(t.id) &&
        t.dependsOn.every((d) => done.has(d)),
    );
  }

  /** Begin a ticket's run at `brief` with a team of its department. */
  async start(ticketId: Id, teamId: Id): Promise<SopRunState> {
    const store = this.deps.store;
    const ticket = store.tickets.require(ticketId);
    if (store.sopRuns.get(ticketId)) fail("invalid-state", `ticket ${ticketId} already has a run`);
    if (ticket.status !== "open") {
      fail("invalid-state", `ticket ${ticketId} is ${ticket.status}, not open`);
    }
    const charter = store.charters.require(ticket.charterId);
    if (charter.status !== "active") {
      fail("invalid-state", `charter ${charter.id} is ${charter.status}, not active`);
    }
    const goal = store.goals.require(charter.goalId);
    const team = store.teams.require(teamId);
    if (team.status !== "active" || team.department !== ticket.department) {
      fail("invalid-input", `team ${teamId} cannot work on a ${ticket.department} ticket`);
    }
    for (const depId of ticket.dependsOn) {
      if (store.tickets.get(depId)?.status !== "done") {
        fail("invalid-state", `ticket ${ticketId} waits for ${depId}, which is not done`);
      }
    }
    const def = this.opts.definitions?.resolve(ticket.department, ticket.taskType);
    const at = nowIso(this.deps);
    const state = store.transaction(() => {
      store.tickets.put({
        ...ticket,
        teamId,
        stage: "brief",
        status: "in-progress",
        fixRounds: 0,
        updatedAt: at,
      });
      return store.sopRuns.put({
        id: ticketId,
        ticketId,
        charterId: charter.id,
        teamId,
        stage: "brief",
        status: "ready",
        rev: 0,
        definitionId: def?.id,
        fixRounds: 0,
        findings: [],
        approvedCardIds: [],
        // The goal's taint rides along for the whole run; only a human clears it.
        taint: goal.taint,
        history: [],
        updatedAt: at,
      });
    });
    await audit(this.deps, "sop.started", ticketId, { teamId, definition: def?.id ?? null });
    return state;
  }

  /** Step until the run needs something from outside: it completed, waits, is blocked or escalated. */
  async run(ticketId: Id, opts: { maxSteps?: number } = {}): Promise<SopRunState> {
    const max = opts.maxSteps ?? MAX_STEPS_PER_RUN;
    for (let i = 0; i < max; i++) {
      const r = await this.step(ticketId);
      if (r.state.status !== "ready" || r.interrupted) return r.state;
    }
    return fail("invalid-state", `ticket ${ticketId} did not settle within ${max} steps`);
  }

  /** One stage attempt, or one check on whatever the run is waiting for. */
  async step(ticketId: Id): Promise<StepResult> {
    if (this.inFlight.has(ticketId)) {
      fail("invalid-state", `ticket ${ticketId} is already being stepped in this process`);
    }
    this.inFlight.add(ticketId);
    try {
      return await this.stepOnce(ticketId);
    } finally {
      this.inFlight.delete(ticketId);
    }
  }

  private async stepOnce(ticketId: Id): Promise<StepResult> {
    const store = this.deps.store;
    let state =
      store.sopRuns.get(ticketId) ?? fail("not-found", `ticket ${ticketId} has no run; start it`);
    let ticket = store.tickets.require(ticketId);
    const settled = (interrupted = false): StepResult => ({ state, ticket, interrupted });
    if (state.status === "completed" || ticket.status === "done" || ticket.status === "cancelled") {
      return settled();
    }
    const charter = store.charters.require(state.charterId);
    if (charter.status !== "active") {
      fail("invalid-state", `charter ${charter.id} is ${charter.status}; its tickets are paused`);
    }
    const def = this.definitionOf(state);

    // Only the user's decision moves an escalated run on (see `resolveEscalation`).
    if (state.status === "escalated") {
      if (!state.escalationCardId) ({ state, ticket } = await this.openEscalation(state));
      return settled();
    }

    // A veto stops everything: no attempt starts while one is active.
    if (this.opts.vetoes.activeFor(ticketId).length > 0) {
      if (state.status !== "blocked-veto") {
        ({ state, ticket } = this.commit(state, { status: "blocked-veto" }));
        await audit(this.deps, "sop.blocked-by-veto", ticketId, { stage: state.stage });
      }
      return settled();
    }
    if (state.status === "blocked-veto") {
      ({ state, ticket } = this.commit(state, {
        status: state.pendingCardId ? "awaiting-approval" : "ready",
      }));
    }

    if (state.status === "awaiting-approval") {
      ({ state, ticket } = await this.checkApproval(state, def));
      if (state.status !== "ready") return settled();
    }

    // Spend is checked before the run starts, never after.
    const period = this.opts.budgets.period();
    const spend = this.opts.budgets.checkSpend(ticket.department, this.stageBudget, period);
    if (!spend.ok) {
      if (state.status !== "awaiting-budget") {
        ({ state, ticket } = this.commit(state, { status: "awaiting-budget" }));
        await audit(this.deps, "sop.awaiting-budget", ticketId, { department: ticket.department });
      }
      return settled();
    }

    const stage = state.stage;
    const team = store.teams.require(state.teamId);
    const members = team.status === "active" ? this.opts.hr.membersOf(team) : [];
    const spec = def?.stages[stage];
    const employee = pickStageEmployee(stage, members, team.leadId, state.builderId, spec?.roles);
    if (!employee) {
      const why =
        stage === "review"
          ? "no reviewer other than the builder is on the team"
          : `nobody on the team can run ${stage}`;
      ({ state, ticket } = this.commit(state, {
        status: "escalated",
        findings: [...state.findings, `escalated: ${why}`],
      }));
      ({ state, ticket } = await this.openEscalation(state));
      return settled();
    }

    // Written before the agent starts: a crash from here on leaves a `running` run to resume.
    if (state.status === "running") {
      await audit(this.deps, "sop.resumed", ticketId, { stage });
    }
    ({ state, ticket } = this.commit(
      state,
      { status: "running", builderId: stage === "build" ? employee.id : state.builderId },
      { assigneeId: stage === "build" ? employee.id : undefined },
    ));

    const runId = this.deps.ids.next("run");
    let exec: StageExecution;
    try {
      exec = await this.opts.executor.execute({
        runId,
        stage,
        ticket,
        charter,
        team,
        teamMembers: members,
        employee,
        fixRound: state.fixRounds,
        findings: state.findings,
        priorEvidence: ticket.evidence,
        approvedCardIds: state.approvedCardIds,
        taint: state.taint,
        budget: { maxCostUsdMicros: Number(this.stageBudget) },
        extraInstructions: spec?.instructions,
      });
    } catch (e) {
      exec = {
        runId,
        outcome: "error",
        finalText: "",
        costMicros: 0,
        taint: state.taint,
        error: e instanceof Error ? `${e.name}: ${e.message}` : "unknown error",
      };
    }

    const cost = costOf(exec);
    if (cost > 0) this.opts.budgets.recordSpend(ticket.department, BigInt(cost), period);
    const at = nowIso(this.deps);
    const j = judge(stage, ticket, def, exec, at);
    const taint = mergeTaint(state.taint, taintOf(exec));
    const entry: SopHistoryEntry = {
      stage,
      outcome: j.outcome,
      employeeId: employee.id,
      roleId: employee.roleId,
      runId,
      summary: oneLine(j.summary, 300),
      evidenceKinds: [...new Set(j.evidence.map((e) => e.kind))],
      evidenceRefs: j.evidence.map((e) => e.ref),
      costMicros: cost,
      lessons: j.lessons,
      at,
    };
    const history = [...state.history, entry];
    const attempt = { stage, employeeId: employee.id, builderId: state.builderId, runId, j };

    if (j.outcome === "needs-approval") {
      ({ state, ticket } = this.commit(state, {
        status: "awaiting-approval",
        pendingCardId: j.pendingCardId,
        history,
        taint,
      }));
      await this.afterAttempt(ticketId, attempt, state);
      return settled();
    }
    if (j.interrupted) {
      ({ state, ticket } = this.commit(state, { status: "ready", history, taint }));
      await this.afterAttempt(ticketId, attempt, state);
      return settled(true);
    }
    if (j.outcome === "pass") {
      ({ state, ticket } = await this.advance(
        state,
        stage,
        { history, taint, evidence: j.evidence },
        j,
      ));
    } else {
      ({ state, ticket } = await this.applyFailure(state, def, {
        findings: j.findings,
        history,
        taint,
        evidence: j.evidence,
      }));
    }
    await this.afterAttempt(ticketId, attempt, state);
    await this.settleStaff(attempt);
    return settled();
  }

  /** The pass path: next stage, or the end of the loop after the retro. */
  private async advance(
    state: SopRunState,
    stage: SopStage,
    done: { history: SopHistoryEntry[]; taint: Taint; evidence: Evidence[] },
    j: Judgement,
  ): Promise<{ state: SopRunState; ticket: OrgTicket }> {
    const ticketId = state.ticketId;
    // The veto may have arrived while the agent was working. A pass cannot carry the ticket into
    // deliver then; the review runs again once the veto is resolved.
    const common = { history: done.history, taint: done.taint, findings: [] };
    if (stage === "review" && this.opts.vetoes.activeFor(ticketId).length > 0) {
      return this.commit(state, { ...common, status: "blocked-veto" }, { evidence: done.evidence });
    }
    const next = nextStage(stage);
    if (next) {
      return this.commit(
        state,
        { ...common, stage: next, status: "ready", pendingCardId: undefined },
        { evidence: done.evidence },
      );
    }
    // Retro passed. Lessons go to the learning plane first, so a crash right here re-runs the retro
    // (and re-queues under keys the sink can drop) rather than losing them.
    await this.queueLessons(state, j.lessons, done);
    const out = this.commit(
      state,
      { ...common, status: "completed", pendingCardId: undefined },
      { evidence: done.evidence },
    );
    logDecision(this.deps, {
      kind: "sop",
      subject: ticketId,
      summary: `ticket ${ticketId} completed its loop`,
      reasons: [`${out.state.history.length} attempt(s), ${out.state.fixRounds} fix round(s)`],
      data: { fixRounds: out.state.fixRounds },
    });
    await audit(this.deps, "sop.completed", ticketId, { fixRounds: out.state.fixRounds });
    return out;
  }

  /**
   * The failure path. A failed attempt uses a fix round; verify and review send the work back to
   * build, other stages retry in place. With the rounds used up the run escalates instead.
   */
  private async applyFailure(
    state: SopRunState,
    def: SopDefinition | undefined,
    f: { findings: string[]; history: SopHistoryEntry[]; taint: Taint; evidence: Evidence[] },
  ): Promise<{ state: SopRunState; ticket: OrgTicket }> {
    const failed = state.stage;
    const resumeAt = retryStage(failed);
    const limit = Math.min(def?.maxFixRounds ?? MAX_FIX_ROUNDS, MAX_FIX_ROUNDS);
    const common = { history: f.history, taint: f.taint, pendingCardId: undefined };
    if (state.fixRounds >= limit) {
      const out = this.commit(
        state,
        {
          ...common,
          stage: resumeAt,
          status: "escalated",
          findings: [
            ...f.findings,
            `escalated: ${state.fixRounds} of ${limit} fix round(s) used and ${failed} still fails`,
          ],
        },
        { evidence: f.evidence },
      );
      return this.openEscalation(out.state);
    }
    return this.commit(
      state,
      {
        ...common,
        stage: resumeAt,
        status: "ready",
        fixRounds: state.fixRounds + 1,
        findings: f.findings,
      },
      { evidence: f.evidence },
    );
  }

  /** Charge the attempt to the right people at HR: a failed review, a passed review, a breach. */
  private async settleStaff(a: {
    stage: SopStage;
    employeeId: Id;
    builderId?: Id;
    j: Judgement;
  }): Promise<void> {
    const { hr } = this.opts;
    // Breaches found by an independent stage are charged to the round's builder; anywhere else to
    // whoever ran the stage. The ids an agent writes in its report are never used.
    const culprit = a.stage === "verify" || a.stage === "review" ? a.builderId : a.employeeId;
    if (culprit) {
      for (const b of a.j.breaches) await hr.recordGuardrailBreach(culprit, b.description);
    }
    // Only the reviewer's own verdict counts: a crashed or report-less review says nothing about
    // the builder, and a guardrail breach has already retired them.
    if (a.stage === "review" && a.builderId && a.j.breaches.length === 0) {
      if (a.j.outcome === "pass") hr.recordPassedReview(a.builderId);
      else if (a.j.verdict === "fail") await hr.recordFailedReview(a.builderId);
    }
  }

  private async afterAttempt(
    ticketId: Id,
    a: { stage: SopStage; employeeId: Id; runId: Id; j: Judgement },
    state: SopRunState,
  ): Promise<void> {
    // Ids, stage and outcome only: never the agent's text.
    await audit(this.deps, "sop.attempt", ticketId, {
      stage: a.stage,
      outcome: a.j.outcome,
      runId: a.runId,
      employeeId: a.employeeId,
      fixRounds: state.fixRounds,
      status: state.status,
    });
  }

  /**
   * What the run was waiting on. A card a human approved lets the stage run again with the card
   * cited; denied or expired counts as a failed attempt; a pending card, or one "approved" by the
   * requester or the org itself, keeps waiting.
   */
  private async checkApproval(
    state: SopRunState,
    def: SopDefinition | undefined,
  ): Promise<{ state: SopRunState; ticket: OrgTicket }> {
    const ticket = this.deps.store.tickets.require(state.ticketId);
    const cardId = state.pendingCardId;
    const card = cardId ? await this.deps.approvals.get(cardId) : undefined;
    const at = nowIso(this.deps);
    const attempt = (summary: string, outcome: SopHistoryEntry["outcome"]): SopHistoryEntry => ({
      stage: state.stage,
      outcome,
      summary,
      evidenceKinds: [],
      evidenceRefs: [],
      costMicros: 0,
      lessons: [],
      at,
    });
    if (!card) {
      return this.applyFailure(state, def, {
        findings: ["the approval card the run stopped on no longer exists"],
        history: [...state.history, attempt("approval card missing", "error")],
        taint: state.taint,
        evidence: [],
      });
    }
    const expired = Date.parse(card.expiresAt) <= this.deps.clock.now().getTime();
    if (card.status === "pending" && !expired) return { state, ticket };
    if (card.status === "approved" || card.status === "consumed") {
      try {
        assertHumanDecision(card);
        if (card.ticketId !== undefined && card.ticketId !== state.ticketId) {
          fail("card-mismatch", `card ${card.id} is for another ticket`);
        }
      } catch {
        await audit(this.deps, "sop.approval-ignored", state.ticketId, { cardId: card.id });
        return { state, ticket };
      }
      // Recorded from the vault's card, never from what an agent said about it.
      const evidence: Evidence = {
        kind: "approval",
        ref: card.id,
        summary: oneLine(`approved by ${card.decidedBy ?? "unknown"}: ${card.title}`, 300),
        at,
      };
      return this.commit(
        state,
        {
          status: "ready",
          pendingCardId: undefined,
          approvedCardIds: [...new Set([...state.approvedCardIds, card.id])],
        },
        { evidence: [evidence] },
      );
    }
    const why = card.status === "denied" ? "denied" : "expired";
    return this.applyFailure(state, def, {
      findings: [`approval card ${card.id} was ${why}; do not retry that action`],
      history: [...state.history, attempt(`approval card ${card.id} was ${why}`, "fail")],
      taint: state.taint,
      evidence: [],
    });
  }

  /** Ask the user what to do with a run that is out of fix rounds or has nobody to run a stage. */
  private async openEscalation(
    state: SopRunState,
  ): Promise<{ state: SopRunState; ticket: OrgTicket }> {
    const store = this.deps.store;
    const ticket = store.tickets.require(state.ticketId);
    const existing = await this.cards.openCard("escalation", state.ticketId);
    if (existing) return this.commit(state, { escalationCardId: existing.id });
    const charter = store.charters.require(state.charterId);
    const dept = DEPARTMENTS[ticket.department];
    const spent = state.history.reduce((n, h) => n + h.costMicros, 0);
    const facts: Record<string, string> = {
      ticket: `${quoted(ticket.title, 80)} (${ticket.id})`,
      charter: `${quoted(charter.title, 80)} (${charter.id})`,
      department: dept.title,
      "resumes at": state.stage,
      "fix rounds used": `${state.fixRounds} of ${MAX_FIX_ROUNDS}`,
      attempts: String(state.history.length),
      spend: formatUsd(usd(BigInt(spent))),
      taint: state.taint.tainted ? "tainted run" : "clean",
      "recent attempts":
        state.history
          .slice(-4)
          .map((h) => `${h.stage}: ${h.outcome}`)
          .join("; ") || "none",
    };
    state.findings.slice(0, 5).forEach((f, i) => (facts[`finding ${i + 1}`] = quoted(f, 200)));
    const card = await this.cards.create({
      purpose: "escalation",
      kind: "other",
      subjectId: state.ticketId,
      tool: SOP_ESCALATION_TOOL,
      args: escalationArgs(state),
      ticketId: state.ticketId,
      title: `Work is stuck: ${quoted(ticket.title, 60)}`,
      summary:
        `The team could not get this ticket past ${state.stage} within ${MAX_FIX_ROUNDS} fix rounds. ` +
        `Approve to give it another set of fix rounds; deny to cancel the ticket. ` +
        `Nothing continues until you decide.`,
      facts,
      stepUp: false,
    });
    logDecision(this.deps, {
      kind: "sop",
      subject: state.ticketId,
      summary: `escalated ticket ${state.ticketId} to the user`,
      reasons: state.findings.slice(-2),
      data: { cardId: card.id, stage: state.stage },
    });
    await audit(this.deps, "sop.escalated", state.ticketId, {
      cardId: card.id,
      stage: state.stage,
    });
    return this.commit(state, { escalationCardId: card.id });
  }

  /**
   * The user's answer to an escalation card. Approve: another set of fix rounds, resuming at the
   * stage the card named. Deny: the ticket is cancelled. A card that expires decides nothing; the
   * run stays escalated and the next step asks again.
   */
  async resolveEscalation(cardId: string): Promise<{
    status: "pending" | "retrying" | "cancelled" | "expired";
    state: SopRunState;
  }> {
    const res = await this.cards.resolve(cardId, "escalation");
    const state = this.deps.store.sopRuns.require(res.link.subjectId);
    if (res.outcome === "pending") return { status: "pending", state };
    if (state.status !== "escalated" || state.escalationCardId !== cardId) {
      fail("invalid-state", `ticket ${state.ticketId} is not waiting on card ${cardId}`);
    }
    if (res.outcome === "expired") {
      const next = this.deps.store.transaction(() => {
        this.cards.markApplied(res.link, "expired");
        return this.commit(state, { escalationCardId: undefined });
      });
      await audit(this.deps, "sop.escalation-expired", state.ticketId, { cardId });
      return { status: "expired", state: next.state };
    }
    if (res.outcome === "denied") {
      const next = this.deps.store.transaction(() => {
        this.cards.markApplied(res.link, "denied");
        return this.commit(state, {}, { ticketStatus: "cancelled" });
      });
      await audit(this.deps, "sop.cancelled", state.ticketId, { cardId });
      return { status: "cancelled", state: next.state };
    }
    this.cards.assertArgs(res.link, escalationArgs(state));
    const next = this.deps.store.transaction(() => {
      this.cards.markApplied(res.link, "approved");
      return this.commit(state, { status: "ready", fixRounds: 0, escalationCardId: undefined });
    });
    logDecision(this.deps, {
      kind: "sop",
      subject: state.ticketId,
      summary: `user gave ticket ${state.ticketId} another set of fix rounds`,
      reasons: [`card ${cardId} approved by ${oneLine(res.card.decidedBy ?? "", 60)}`],
      data: { cardId, resumesAt: state.stage },
    });
    await audit(this.deps, "sop.retrying", state.ticketId, { cardId, stage: state.stage });
    return { status: "retrying", state: next.state };
  }

  private async queueLessons(
    state: SopRunState,
    lessons: readonly string[],
    done: { history: SopHistoryEntry[]; taint: Taint },
  ): Promise<void> {
    const sink = this.deps.lessons;
    const last = done.history.at(-1);
    const employeeId = state.builderId ?? last?.employeeId;
    if (!sink || lessons.length === 0 || !employeeId) return;
    const ticket = this.deps.store.tickets.require(state.ticketId);
    for (const text of lessons) {
      const lesson: LessonCandidate = {
        key: sha256Hex(`${state.ticketId}\n${text}`),
        ticketId: state.ticketId,
        charterId: state.charterId,
        employeeId,
        taskType: ticket.taskType,
        text,
        runId: last?.runId,
        at: nowIso(this.deps),
        tainted: done.taint.tainted,
        taintSources: [...done.taint.sources],
      };
      try {
        await sink.queue(lesson);
      } catch {
        // Lessons are best effort and stay in the run history; the ticket is not held up for them.
        await audit(this.deps, "sop.lesson-queue-failed", state.ticketId, { key: lesson.key });
      }
    }
  }

  private definitionOf(state: SopRunState): SopDefinition | undefined {
    if (!state.definitionId) return undefined;
    // A run that started under a definition does not quietly fall back to looser rules.
    return (
      this.opts.definitions?.get(state.definitionId) ??
      fail("invalid-state", `SOP definition ${state.definitionId} is not registered`)
    );
  }

  /**
   * The one write path for a run: state and ticket together, refusing if another writer got there
   * first (the revision no longer matches what this step read).
   */
  private commit(
    prev: SopRunState,
    patch: Partial<SopRunState>,
    extra: { evidence?: Evidence[]; assigneeId?: Id; ticketStatus?: OrgTicket["status"] } = {},
  ): { state: SopRunState; ticket: OrgTicket } {
    const store = this.deps.store;
    const at = nowIso(this.deps);
    return store.transaction(() => {
      const fresh = store.sopRuns.get(prev.ticketId);
      if (!fresh || fresh.rev !== prev.rev) {
        fail("invalid-state", `run ${prev.ticketId} changed while this step was working on it`);
      }
      const state = store.sopRuns.put({ ...prev, ...patch, rev: prev.rev + 1, updatedAt: at });
      const ticket = store.tickets.require(prev.ticketId);
      const written = store.tickets.put({
        ...ticket,
        stage: state.stage,
        fixRounds: state.fixRounds,
        status:
          ticket.status === "cancelled"
            ? "cancelled"
            : (extra.ticketStatus ?? ticketStatusFor(state)),
        assigneeId: extra.assigneeId ?? ticket.assigneeId,
        evidence: [...ticket.evidence, ...(extra.evidence ?? [])],
        updatedAt: at,
      });
      return { state, ticket: written };
    });
  }
}
