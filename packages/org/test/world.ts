import type { DepartmentId, GoalSource, RunInput, SopStage, Charter, Goal } from "@hades/schemas";
import type { LessonCandidate, OrgDeps } from "../src/context";
import { decomposeCharter } from "../src/decompose";
import { defaultNeeds } from "../src/hr";
import type { CharterOverrides } from "../src/intake";
import { micros, usdDollars } from "../src/money";
import type { OrgTicket } from "../src/model";
import { createOrg, type Org, type OrgOptions } from "../src/org";
import { SOP_STAGES, stageGates, type StageReport } from "../src/sop-stages";
import type { OrgStore } from "../src/store/types";
import { makeRig, ScriptedRunner, type Rig, type ScriptFn } from "./helpers";

/** The stage a scripted run is asked to do, read from the task text the executor built. */
export const stageOf = (input: RunInput): SopStage => {
  const m = /^Stage: (\w+)/.exec(input.task);
  const stage = SOP_STAGES.find((s) => s === m?.[1]);
  if (!stage) throw new Error(`no stage in task: ${input.task.slice(0, 80)}`);
  return stage;
};

export const deptOf = (input: RunInput): DepartmentId =>
  input.taskType.split(".")[0] as DepartmentId;

/** A closing report that passes `stage`, with evidence that meets its built-in gate. */
export function passText(
  stage: SopStage,
  department: DepartmentId,
  over: Partial<StageReport> = {},
): string {
  const evidence = stageGates(stage, department).map((anyOf, i) => ({
    kind: anyOf[0],
    ref: `${stage}-${anyOf[0]}-${i}`,
    summary: `${stage} evidence ${i}`,
  }));
  const report = { verdict: "pass", evidence, findings: [], lessons: [], breaches: [], ...over };
  return `Finished the ${stage} stage.\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\``;
}

export const failText = (findings: string[], over: Partial<StageReport> = {}): string =>
  `\`\`\`json\n${JSON.stringify({ verdict: "fail", evidence: [], findings, ...over })}\n\`\`\``;

export const happyScript: ScriptFn = (input) => ({
  finalText: passText(stageOf(input), deptOf(input)),
});

export interface World extends Rig {
  org: Org;
  runner: ScriptedRunner;
  lessons: LessonCandidate[];
}

export function makeWorld(
  o: {
    script?: ScriptFn;
    store?: OrgStore;
    org?: OrgOptions;
    deps?: Partial<OrgDeps>;
    /** A second "process" over the same ports (clock, ids, approvals, audit, tokens). */
    share?: World;
  } = {},
): World {
  const rig = makeRig({}, o.store);
  if (o.share) {
    const { clock, ids, approvals, audit, tokens } = o.share;
    Object.assign(rig, { clock, ids, approvals, audit, tokens });
    Object.assign(rig.deps, { clock, ids, approvals, audit, tokens });
  }
  const runner = new ScriptedRunner(o.script ?? happyScript);
  const lessons: LessonCandidate[] = [];
  Object.assign(rig.deps, {
    runner,
    lessons: { queue: async (l: LessonCandidate) => void lessons.push(l) },
    ...o.deps,
  });
  const org = createOrg(rig.deps, o.org);
  return { ...rig, org, runner, lessons };
}

export const DEFAULT_GOAL = "Fix the failing lint errors in the repo";

/** Goal to active charter with tickets, the way a user would take it through the console. */
export async function activeCharter(
  w: World,
  text = DEFAULT_GOAL,
  opts: { source?: GoalSource; overrides?: CharterOverrides } = {},
): Promise<{ goal: Goal; charter: Charter; tickets: OrgTicket[] }> {
  const goal = await w.org.intake.submitGoal({ text, source: opts.source ?? "console" });
  const draft = await w.org.intake.proposeCharter(goal.id, opts.overrides);
  const card = await w.org.intake.requestConfirmation(draft.id);
  w.approvals.decide(card.id, "approved", "user");
  await w.org.applyDecision(card.id);
  const charter = w.store.charters.require(draft.id);
  const active = w.store.goals.require(goal.id);
  const tickets = await decomposeCharter(w.deps, charter, active);
  return { goal: active, charter, tickets };
}

export const fund = (w: World, department: DepartmentId, dollars = 100): void => {
  w.org.budgets.allocate(department, micros(usdDollars(dollars)));
};

/** An active charter with one software-development ticket, a team, a budget and a started run. */
export async function startedTicket(
  w: World,
  opts: {
    text?: string;
    source?: GoalSource;
    /** Department budget in dollars; null leaves it without an envelope. */
    dollars?: number | null;
    needs?: string[];
  } = {},
) {
  const { charter, tickets, goal } = await activeCharter(w, opts.text, { source: opts.source });
  const ticket = tickets.find((t) => t.department === "software-development") ?? tickets[0]!;
  if (opts.dollars !== null) fund(w, ticket.department, opts.dollars ?? 100);
  const formed = await w.org.hr.formTeam({
    department: ticket.department,
    needs: opts.needs ?? defaultNeeds(ticket.department),
    charterId: charter.id,
  });
  await w.org.sop.start(ticket.id, formed.team.id);
  return { goal, charter, ticket, tickets, team: formed.team, members: formed.members };
}

/** A promise that settles when the test says so, for holding a scripted run mid-flight. */
export function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** Step a run until `done(state)` holds or it stops moving. */
export async function stepUntil(
  w: World,
  ticketId: string,
  done: (s: import("../src/model").SopRunState) => boolean,
  max = 30,
): Promise<import("../src/model").SopRunState> {
  for (let i = 0; i < max; i++) {
    const s = w.store.sopRuns.require(ticketId);
    if (done(s)) return s;
    await w.org.sop.step(ticketId);
  }
  throw new Error("stepUntil: condition never held");
}

/** A scripted runner whose reply for a stage can depend on how often that stage has run. */
export function perStage(
  rules: Partial<
    Record<SopStage, (n: number, input: RunInput) => ReturnType<ScriptFn> | undefined>
  >,
): ScriptFn {
  const seen: Partial<Record<SopStage, number>> = {};
  return (input, call) => {
    const stage = stageOf(input);
    const n = (seen[stage] = (seen[stage] ?? 0) + 1);
    return rules[stage]?.(n, input) ?? happyScript(input, call);
  };
}
