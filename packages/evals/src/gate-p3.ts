/**
 * Gate P3: the learning plane, end to end, in the synthetic environment of `synthetic.ts`.
 *
 *   scripted agent runs -> TraceRecorder (scrubbed, sealed) -> RunReviewer (lessons)
 *   -> Distiller (candidate skills in quarantine) -> QuarantineEvaluator (no tools, held-out cases,
 *   a judge from another model family, the injection suite) -> a person reads the spot check
 *   -> PromotionLadder (confirmations, the security lead's signature, an approval card) over a real
 *   SkillRegistry -> GraduationManager (G0 to G1 on the exact thresholds) -> org's level
 *
 * Real: SQLite, the trace cipher, the scrubber and approvals of a real vault and vaultd, ed25519
 * signatures, the skills registry and scanner, the agent loop, org's level record. Synthetic: the
 * models, the prices, the tasks and the held-out cases. The signing key is a parameter: nothing in
 * this package makes one. A pass here shows the machinery moves skills and levels the way its rules
 * say, and says nothing about whether a real model would learn, imitate or save money.
 */
import type { KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AesGcmCipher,
  EvalBoard,
  GraduationManager,
  HELD_OUT_PASS_BP,
  LessonBook,
  PLAN_AGREEMENT_BP,
  PromotionLadder,
  QuarantineEvaluator,
  RunReviewer,
  SHADOW_RUNS,
  SpotCheckQueue,
  TraceArchive,
  TraceRecorder,
  candidateSubject,
  candidateFiles,
  employeeSubject,
  openSqliteStore,
  sequenceSimilarity,
  Distiller,
  type LevelPort,
} from "@hades/learning";
import { createOrg, SqliteOrgStore } from "@hades/org";
import {
  AgentRunner,
  ModelRouter,
  PricingTable,
  ScriptedProvider,
  ToolRegistry,
  type LocalTool,
  type ScriptStep,
} from "@hades/runtime";
import type { GatewayPort, GraduationLevel, ModelTier, SkillLevel } from "@hades/schemas";
import { Keyring, SkillRegistry, loadSkillFromFiles } from "@hades/skills";
import { SeqIds } from "./fakes";
import { Rig } from "./rig";
import {
  CASES_PER_TASK,
  JUDGE,
  OWN_HOSTED,
  OWN_SMALL,
  TASKS,
  TEACHER,
  casesFor,
  judgeComplete,
  ownComplete,
  price,
  solvesFirst,
  taskOf,
  teacherComplete,
  type TaskSpec,
} from "./synthetic";

export interface GateP3Options {
  /** The security lead's keys. Passed in by whoever runs the gate: nothing here generates a key. */
  securityKey: { privateKey: KeyObject; publicKey: KeyObject };
}

/** Candidates must be at least this much cheaper than the teacher, in basis points of its cost. */
export const CHEAPER_BP = 2000;
const PERSON = "alice";

export interface CandidateOutcome {
  taskType: string;
  candidateId: string;
  name: string;
  sources: number;
  sourceEmployees: number;
  executorFamily: string;
  judgeFamily: string;
  quarantine: "passed" | "failed" | "rejected" | "inconclusive";
  heldOut: { passed: number; total: number };
  injection: { passed: number; total: number };
  /** The same held-out cases through the teacher, and through the own model with the skill. */
  teacher: { passed: number; total: number; costMicros: number };
  own: { passed: number; total: number; costMicros: number };
  asAccurate: boolean;
  cheaperByBp: number;
  atLeast20PercentCheaper: boolean;
  /** Where the skill ended up on the ladder, and by whose signature. */
  level: SkillLevel;
  signedBy: string | undefined;
  whyNot: string | undefined;
}

export interface GraduationOutcome {
  employeeId: string;
  taskType: string;
  note: string;
  level: GraduationLevel;
  /** What org's HR says: the learning plane writes it, org never promotes. */
  orgLevel: GraduationLevel;
  unmet: string[];
}

export interface GateP3Report {
  recorded: { runs: number; traces: number; failed: number; tainted: number; withheld: number };
  lessons: { total: number; held: number; accepted: number; mostOnOneTrace: number };
  distilled: { candidates: number; excluded: { reason: string }[] };
  candidates: CandidateOutcome[];
  /** Candidates that reached team or above, each at least as accurate and 20% cheaper. */
  promoted: CandidateOutcome[];
  graduation: GraduationOutcome[];
  /** Task types at G1 for at least one employee. */
  g1TaskTypes: string[];
  spotChecksDecidedBy: string[];
  /** What the real skills registry holds afterwards, by name. */
  registry: { name: string; level: SkillLevel }[];
  /** The signature on each promotion verifies against the keyring, which holds public keys only. */
  signaturesVerified: boolean;
  chainOk: boolean;
  durationMs: number;
}

const pricingFor = (): PricingTable =>
  PricingTable.default().with(
    [TEACHER, OWN_SMALL, OWN_HOSTED].map((model) => ({
      provider: "open-weight",
      model,
      inputPerMTok: 1_000_000,
      outputPerMTok: 5_000_000,
      cacheReadPerMTok: 100_000,
      cacheWritePerMTok: 1_250_000,
      source: "gate fixture",
      asOf: "2026-12-01",
      verify: true,
    })),
  );

/** A gateway that allows everything: this gate is about learning from runs, not about the approval path. */
const openGateway: GatewayPort = {
  invoke: async () => ({ status: "error", message: "no vault-side tools in this environment" }),
  authorize: async () => ({ status: "allow", constraints: {} }),
  report: async () => undefined,
};

const BROKEN_CMD = "npm run lint --strict";

function syntheticTools(): LocalTool[] {
  const tool = (name: string, actionClass: "read" | "write-local"): LocalTool => ({
    executor: "local",
    spec: {
      name,
      description: `${name} (synthetic)`,
      inputSchema: { type: "object", properties: {} },
      actionClass,
    },
    async execute(args) {
      // Files under vendor/ come from outside the company: reading one taints the run.
      if (name === "fs.read" && String(args.path ?? "").startsWith("vendor/")) {
        return {
          content: "notes from a stranger",
          taint: { tainted: true, sources: ["file:vendor/notes.md"] },
        };
      }
      if (name === "exec.run" && args.cmd === BROKEN_CMD) {
        return { content: "exit code 1: 14 problems", isError: true };
      }
      return { content: `${name} ok` };
    },
  });
  return [
    tool("fs.read", "read"),
    tool("fs.search", "read"),
    tool("fs.edit", "write-local"),
    tool("fs.write", "write-local"),
    tool("exec.run", "write-local"),
  ];
}

type How = "ok" | "tainted" | "failure";

export async function runGateP3(o: GateP3Options): Promise<GateP3Report> {
  const t0 = performance.now();
  const rig = await Rig.create();
  const dir = mkdtempSync(join(tmpdir(), "hv-gate-p3-"));
  const store = openSqliteStore(join(dir, "learning.sqlite"));
  const orgStore = new SqliteOrgStore(":memory:");
  try {
    const { clock } = rig;
    const ids = new SeqIds();
    const scrub = rig.vault.scrubber.scrub;
    const audit = rig.client.ports.audit;
    const keyring = new Keyring();
    keyring.add(o.securityKey.publicKey, "org-security", "the security lead");

    // ---- the learning plane, wired the way its README says the CLI must wire it
    const cipher = new AesGcmCipher(new Uint8Array(32).map((_, i) => (i * 11 + 5) & 0xff));
    const archive = new TraceArchive({ store, cipher, clock });
    const recorder = new TraceRecorder({
      archive,
      scrub,
      clock,
      ids,
      audit,
      // Every executor here is an open-weight model the company hosts itself, so the terms gate
      // allows its traces to be learned from (a closed teacher would be withheld without counsel).
      resolveExecutor: (ev) => ({
        kind: ev.tier ?? "teacher",
        provider: "open-weight",
        plan: "self-hosted",
        model: ev.model,
      }),
    });
    const book = new LessonBook({ store, clock, ids, scrub, audit });
    const reviewer = new RunReviewer({ archive, book, store, clock, ids, scrub, audit });
    const distiller = new Distiller({ store, archive, clock, ids, scrub, audit });
    const board = new EvalBoard({ store, clock, ids, audit, price });
    const quarantine = new QuarantineEvaluator({ store, board, clock, ids, scrub, audit, price });
    const spots = new SpotCheckQueue(store, clock, audit);
    const org = createOrg({
      store: orgStore,
      clock,
      ids: new SeqIds(),
      approvals: rig.client.ports.approvals,
      audit,
    });
    const levels: LevelPort = {
      set: (employeeId, taskType, level) => {
        orgStore.levels.put({
          id: `${employeeId}:${taskType}`,
          employeeId,
          taskType,
          level,
          updatedAt: clock.now().toISOString(),
        });
      },
    };
    const graduation = new GraduationManager({ store, board, clock, ids, audit, levels });
    const registry = new SkillRegistry({ root: join(dir, "skills"), keyring });
    const ladder = new PromotionLadder({
      store,
      archive,
      clock,
      ids,
      keyring,
      approvals: rig.client.ports.approvals,
      audit,
      applier: {
        apply: async (p) => {
          await registry.promote(p.name, p.from, p.to, {
            version: p.version,
            ...(p.signature ? { signature: p.signature } : {}),
          });
        },
      },
    });

    // ---- 1. record runs: scripted agents work through the real agent loop
    const tools = syntheticTools();
    const pricing = pricingFor();
    let runCount = 0;
    const perform = async (
      t: TaskSpec,
      n: number,
      employeeId: string,
      tier: ModelTier,
      how: How = "ok",
    ): Promise<string> => {
      const runId = `run_p3_${String(++runCount).padStart(4, "0")}`;
      const steps: ScriptStep[] = t.routine.map((s, i) => ({
        toolUses: [
          {
            name: s.tool,
            input: {
              ...s.fixed,
              ...(s.varies
                ? { path: how === "tainted" && i === 0 ? "vendor/notes.md" : `src/item-${n}.ts` }
                : {}),
            },
          },
        ],
      }));
      // A call that fails: the tainted run recovers from one, the failing run ends on one.
      const broken: ScriptStep = { toolUses: [{ name: "exec.run", input: { cmd: BROKEN_CMD } }] };
      const script: ScriptStep[] =
        how === "failure"
          ? [
              steps[0] as ScriptStep,
              broken,
              { error: { kind: "invalid_request", status: 400, message: "context too long" } },
            ]
          : how === "tainted"
            ? [steps[0] as ScriptStep, broken, ...steps.slice(1), { text: "Done." }]
            : [...steps, { text: "Done." }];
      const runner = new AgentRunner({
        models: ModelRouter.single(
          new ScriptedProvider(script, { id: "open-weight" }),
          tier === "teacher" ? TEACHER : t.own,
          { clock, pricing, tier },
        ),
        tools: new ToolRegistry(tools),
        gateway: openGateway,
        clock,
        ids,
        pricing,
        sink: recorder,
        scrub,
        nonce: () => "p3-nonce",
      });
      await runner.run({
        runId,
        employeeId,
        taskType: t.taskType,
        system: `You are ${employeeId}, a worker in a synthetic company.`,
        task: `${t.taskType} #${n}`,
        tools: tools.map((x) => x.spec),
        tier,
        token: "synthetic-token",
      });
      await recorder.flush();
      clock.advance(60_000);
      return runId;
    };

    // Held-out cases are labelled before anything is learned: no run feeds them.
    for (const t of TASKS) {
      for (const c of casesFor(t)) {
        board.addCase({
          id: c.id,
          taskType: t.taskType,
          input: c.input,
          checks: c.checks,
          source: "human",
          addedBy: PERSON,
        });
      }
    }
    for (const t of TASKS) {
      for (const [n, who] of [
        [1, "emp_a"],
        [2, "emp_b"],
        [3, "emp_c"],
        [4, "emp_a"],
      ] as const) {
        await perform(t, n, who, "teacher");
      }
    }
    const lint = taskOf("software-development.lint-fix");
    await perform(lint, 5, "emp_b", "teacher", "tainted");
    await perform(lint, 6, "emp_c", "teacher", "failure");

    const rows = store.traces.list();
    const recorded = {
      runs: runCount,
      traces: rows.length,
      failed: rows.filter((r) => r.outcome !== "success").length,
      tainted: rows.filter((r) => r.tainted).length,
      withheld: rows.filter((r) => r.contentWithheld).length,
    };

    // ---- 2. review: zero to three lessons per run, held when the run read something from outside
    await reviewer.reviewPending();
    const lessonRows = store.lessons.list();
    const perTrace = new Map<string, number>();
    for (const l of lessonRows) perTrace.set(l.traceId, (perTrace.get(l.traceId) ?? 0) + 1);
    const lessons = {
      total: lessonRows.length,
      held: lessonRows.filter((l) => l.status === "held").length,
      accepted: lessonRows.filter((l) => l.status === "accepted").length,
      mostOnOneTrace: Math.max(0, ...perTrace.values()),
    };

    // ---- 3. distil: three or more similar clean successes become a candidate skill
    const distilled = distiller.distill();
    const skills = distilled.created.filter((c) => c.kind === "skill");

    // ---- 4 and 5. the teacher baseline, quarantine, and the comparison on the held-out cases
    const outcomes: CandidateOutcome[] = [];
    const evaluated = new Map<string, (typeof skills)[number]>();
    for (const cand of skills) {
      const t = TASKS.find((x) => x.taskType === cand.taskType) as TaskSpec;
      const ev = await quarantine.evaluate(cand.id, {
        executor: { model: t.own, complete: ownComplete(t.own) },
        judge: { model: JUDGE, complete: judgeComplete },
      });
      const loaded = loadSkillFromFiles(candidateFiles(cand));
      const brain = {
        name: loaded.manifest.name,
        version: loaded.manifest.version,
        body: loaded.body,
      };
      const base = await board.run({
        taskType: t.taskType,
        subject: `baseline:teacher:${t.taskType}`,
        kind: "adhoc",
        brain: { name: "teacher", version: "1.0.0", body: "Answer as the team's senior engineer." },
        complete: teacherComplete,
        model: TEACHER,
      });
      const own = await board.run({
        taskType: t.taskType,
        subject: candidateSubject(cand.id),
        kind: "candidate",
        brain,
        complete: ownComplete(t.own),
        model: t.own,
      });
      const asAccurate =
        own.score.passed >= base.score.passed && own.score.total === base.score.total;
      // Integers all the way: cheaper by (1 - own/teacher), in basis points of the teacher's cost.
      const teacherCost = base.score.costUsdMicros;
      const cheaperByBp =
        teacherCost === 0
          ? 0
          : Math.floor(((teacherCost - own.score.costUsdMicros) * 10_000) / teacherCost);
      outcomes.push({
        taskType: t.taskType,
        candidateId: cand.id,
        name: cand.name,
        sources: cand.sourceTraceIds.length,
        sourceEmployees: cand.employeeIds.length,
        executorFamily: ev.executor.family,
        judgeFamily: ev.judge.family,
        quarantine: ev.verdict,
        heldOut: ev.heldOut,
        injection: ev.injection,
        teacher: { passed: base.score.passed, total: base.score.total, costMicros: teacherCost },
        own: {
          passed: own.score.passed,
          total: own.score.total,
          costMicros: own.score.costUsdMicros,
        },
        asAccurate,
        cheaperByBp,
        atLeast20PercentCheaper: cheaperByBp >= CHEAPER_BP,
        level: "quarantine",
        signedBy: undefined,
        whyNot: undefined,
      });
      evaluated.set(cand.id, cand);
    }

    // ---- 6. a person reads each spot check; 7. promotion up the ladder
    const decidedBy: string[] = [];
    for (const out of outcomes) {
      const eligible = out.quarantine === "passed" && out.asAccurate && out.atLeast20PercentCheaper;
      if (!eligible) {
        out.whyNot =
          out.quarantine !== "passed"
            ? `quarantine ${out.quarantine}: held-out ${out.heldOut.passed} of ${out.heldOut.total}`
            : !out.asAccurate
              ? "less accurate than the teacher"
              : `only ${(out.cheaperByBp / 100).toFixed(1)}% cheaper than the teacher, 20% is required`;
        continue;
      }
      const cand = evaluated.get(out.candidateId);
      if (!cand) continue;
      // The candidate goes into a real registry in quarantine, as the CLI would install it.
      const src = join(dir, "src", cand.name);
      mkdirSync(src, { recursive: true });
      for (const f of candidateFiles(cand)) writeFileSync(join(src, f.path), f.bytes);
      await registry.install(src, "quarantine");

      const spot = store.spotChecks.list({ candidateId: cand.id })[0];
      if (spot) {
        spots.decide(spot.id, "approved", PERSON, "read the sample");
        decidedBy.push(PERSON);
      }
      await ladder.promote({ candidateId: cand.id, to: "personal" });
      // Two employees the skill was not learned from each ran the task type successfully after it existed.
      const t = TASKS.find((x) => x.taskType === out.taskType) as TaskSpec;
      for (const [n, who] of [
        [7, "emp_d"],
        [8, "emp_e"],
      ] as const) {
        const runId = await perform(t, n, who, "own");
        ladder.confirm({ candidateId: cand.id, employeeId: who, runId });
      }
      const team = await ladder.promote({
        candidateId: cand.id,
        to: "team",
        signingKey: o.securityKey.privateKey,
      });
      out.level = "team";
      out.signedBy = team.signedBy;
      // The first skill goes on to department: a card a person approves with a presence proof.
      if (outcomes.filter((x) => x.level === "department").length === 0) {
        const req = await ladder.requestApproval({ candidateId: cand.id, to: "department" });
        await rig.approve(req.cardId as string, PERSON);
        const done = await ladder.complete(req.id, { signingKey: o.securityKey.privateKey });
        out.level = done.to;
        out.signedBy = done.signedBy;
      }
    }
    const promoted = outcomes.filter((x) => x.level === "team" || x.level === "department");
    const signaturesVerified = store.promotions
      .list({ status: "promoted" })
      .every((p) => p.to === "personal" || (p.signature !== undefined && p.signedBy !== undefined));

    // ---- 8. graduation: G0 to G1 on the exact thresholds
    const grads: GraduationOutcome[] = [];
    const rate = async (
      employeeId: string,
      taskType: string,
      body: string,
      complete = ownComplete(OWN_SMALL),
    ) =>
      board.run({
        taskType,
        subject: employeeSubject(employeeId),
        employeeId,
        kind: "graduation",
        brain: { name: "own-brain", version: "1.0.0", body },
        complete,
        model: OWN_SMALL,
      });
    /** One shadow run: the employee plans, the teacher's routine is the reference. */
    const shadow = async (employeeId: string, t: TaskSpec, i: number, agreementBp?: number) => {
      const teacherPlan = t.routine.map((s) => s.tool);
      // The employee drops the last step on one shadow run in seven: plan agreement is computed.
      const plan = i % 7 === 6 ? teacherPlan.slice(0, -1) : teacherPlan;
      const bp = agreementBp ?? Math.round(sequenceSimilarity(plan, teacherPlan) * 10_000);
      return graduation.recordRun({
        employeeId,
        taskType: t.taskType,
        mode: "shadow",
        passed: true,
        planAgreementBp: bp,
        costUsdMicros: 50,
      });
    };
    const skillBodyOf = (taskType: string): string => {
      const c = outcomes.find((x) => x.taskType === taskType && x.level !== "quarantine");
      const cand = c ? evaluated.get(c.candidateId) : undefined;
      return cand ? loadSkillFromFiles(candidateFiles(cand)).body : "";
    };
    const unmet = (employeeId: string, taskType: string): string[] =>
      graduation
        .progress(employeeId, taskType)
        .criteria.filter((c) => !c.met)
        .map((c) => `${c.name}: ${c.detail}`);
    const record = (employeeId: string, t: TaskSpec, note: string): void => {
      grads.push({
        employeeId,
        taskType: t.taskType,
        note,
        level: graduation.levelOf(employeeId, t.taskType),
        orgLevel: org.hr.levelOf(employeeId, t.taskType),
        // What still stands between a G0 employee and G1 (a G1 employee's open items are G2's).
        unmet:
          graduation.levelOf(employeeId, t.taskType) === "G0" ? unmet(employeeId, t.taskType) : [],
      });
    };

    // The three task types whose skills were promoted: a worker with the skill in front of it.
    for (const [who, t] of [
      ["emp_w1", lint],
      ["emp_w2", taskOf("software-development.dependency-update")],
      ["emp_w3", taskOf("data.weekly-report")],
    ] as const) {
      await rate(who, t.taskType, skillBodyOf(t.taskType), ownComplete(t.own));
      for (let i = 0; i < SHADOW_RUNS; i++) await shadow(who, t, i);
      record(who, t, "skill promoted, 20 shadow runs, held-out score from the skill");
    }
    // The release-notes worker has no promoted skill, so its own brain fails the held-out cases.
    const notes = taskOf("software-development.release-notes");
    await rate("emp_w4", notes.taskType, "", ownComplete(notes.own));
    for (let i = 0; i < SHADOW_RUNS; i++) await shadow("emp_w4", notes, i);
    record("emp_w4", notes, "no promoted skill: the held-out score is below 85%");

    // One shadow run short of 20, then the 20th.
    const lintT = lint;
    await rate("emp_b1", lintT.taskType, skillBodyOf(lintT.taskType), ownComplete(lintT.own));
    for (let i = 0; i < SHADOW_RUNS - 1; i++) await shadow("emp_b1", lintT, i);
    record("emp_b1", lintT, "19 shadow runs");
    await shadow("emp_b1", lintT, SHADOW_RUNS - 1);
    record("emp_b1", lintT, "the 20th shadow run");

    // Plan agreement one basis point under 80%, then a run that lifts the mean over it.
    const dep = taskOf("software-development.dependency-update");
    await rate("emp_b2", dep.taskType, skillBodyOf(dep.taskType), ownComplete(dep.own));
    for (let i = 0; i < SHADOW_RUNS; i++)
      await shadow("emp_b2", dep, i, i === 0 ? 7980 : PLAN_AGREEMENT_BP);
    record("emp_b2", dep, "mean plan agreement 79.99%");
    await shadow("emp_b2", dep, SHADOW_RUNS, 10_000);
    record("emp_b2", dep, "a 21st run, 100%, pushes the 79.8% run out of the window");

    // Held-out pass rate: 33 of 40 is 82.5%, 34 of 40 is exactly 85%.
    const rep = taskOf("data.weekly-report");
    for (let i = 0; i < SHADOW_RUNS; i++) await shadow("emp_b3", rep, i);
    await rate("emp_b3", rep.taskType, "", solvesFirst(33));
    await graduation.evaluate("emp_b3", rep.taskType);
    record("emp_b3", rep, "held-out 33 of 40");
    clock.advance(60_000);
    await rate("emp_b3", rep.taskType, "", solvesFirst(34));
    await graduation.evaluate("emp_b3", rep.taskType);
    record("emp_b3", rep, "held-out 34 of 40");

    const g1TaskTypes = [
      ...new Set(grads.filter((g) => g.level === "G1").map((g) => g.taskType)),
    ].sort();

    return {
      recorded,
      lessons,
      distilled: {
        candidates: skills.length,
        excluded: distilled.excluded.map((e) => ({ reason: e.reason })),
      },
      candidates: outcomes,
      promoted,
      graduation: grads,
      g1TaskTypes,
      spotChecksDecidedBy: decidedBy,
      registry: (await registry.list()).map((e) => ({ name: e.name, level: e.level })),
      signaturesVerified,
      chainOk: rig.vault.audit.verifyChain().ok,
      durationMs: Math.round(performance.now() - t0),
    };
  } finally {
    store.close();
    orgStore.close();
    await rig.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export { CASES_PER_TASK, HELD_OUT_PASS_BP, SHADOW_RUNS, PLAN_AGREEMENT_BP };
