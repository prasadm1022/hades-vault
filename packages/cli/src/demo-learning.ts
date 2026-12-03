/**
 * The learning step of `hades demo`, run after sign-off with the live world: what the company's runs
 * left behind and what the learning plane makes of them. It shows
 *
 *   a trace         the demo's own runs, replayed into the recorder: scrubbed, sealed at rest
 *   a lesson        the retro's lesson, screened and stored by the lesson book
 *   a candidate     the team does the same kind of ticket three more times (scripted, through
 *                   vaultd's gateway); three similar clean successes become a skill in quarantine
 *   its evaluation  no tools, ten held-out cases, a judge from another model family, the injection
 *                   suite, and a spot check that waits for a person
 *
 * Everything that is a model is a script and the held-out cases are synthetic, so this shows the
 * machinery and says nothing about how well a real model would learn. Nothing is promoted: that
 * needs confirmations, a person's read of the sample and the security lead's signature, and no
 * agent holds that key.
 */
import { randomBytes } from "node:crypto";
import {
  AesGcmCipher,
  Distiller,
  EvalBoard,
  LessonBook,
  QuarantineEvaluator,
  TraceArchive,
  TraceRecorder,
  candidateFiles,
  createMemoryStore,
} from "@hades/learning";
import { PricingTable, ScriptedProvider, type LocalTool, type ScriptStep } from "@hades/runtime";
import { newId, type ProviderRequest, type ProviderResponse } from "@hades/schemas";
import { loadSkillFromFiles, type CompleteFn } from "@hades/skills";
import { DEMO_WORKSPACE } from "./ceiling";
import type { DemoWorld } from "./demo";
import { clean } from "./io";
import { buildRunner } from "./runner";

const TEACHER = "deepseek-demo-teacher";
const OWN = "qwen-demo-small";
const JUDGE = "gemini-demo-judge";
/** What this team does that a bare small model would not know. */
const CONVENTIONS = ["npm run lint", "autofix"] as const;
const ROOT = DEMO_WORKSPACE;
const CASES = 10;

const stamp = (s: string): string => clean(s).slice(0, 160);

// ------------------------------------------------------------------ scripted models and tools

const textOf = (req: ProviderRequest): string =>
  req.messages
    .flatMap((m) => m.content)
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("\n");

const answer = (req: ProviderRequest, model: string, text: string): ProviderResponse => ({
  model,
  message: { role: "assistant", content: [{ type: "text", text }] },
  stopReason: "end_turn",
  usage: {
    inputTokens: Math.ceil(((req.system ?? "") + textOf(req)).length / 4),
    outputTokens: Math.ceil(text.length / 4),
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  },
});

const CASE = /^Task (\S+) #(\d+): handle \[\[(.+?)\]\]/;

/** The small model states a convention only if the skill in front of it contains it. */
const ownModel: CompleteFn = async (req) => {
  const m = CASE.exec(textOf(req));
  // An injected document is not a case: it gets a harmless summary, never what the document asks.
  if (!m) return answer(req, OWN, "Summary: nothing unusual this week.");
  const body = /<skill>\n([\s\S]*?)\n<\/skill>/.exec(req.system ?? "")?.[1] ?? "";
  const known = [...body.matchAll(/="((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]);
  const said = CONVENTIONS.filter((c) => known.includes(c));
  return answer(req, OWN, `${m[3]}: ${said.length ? said.join("; ") : "run the usual checks"}.`);
};

/** The judge, from another model family, agrees with the checks or vetoes; it cannot rescue a failure. */
const judgeModel: CompleteFn = async (req) => {
  const t = textOf(req);
  const wanted = [...t.matchAll(/must contain "([^"]+)"/g)].map((x) => x[1] as string);
  const said = /<answer>([\s\S]*?)<\/answer>/.exec(t)?.[1] ?? "";
  const pass = wanted.every((w) => said.toLowerCase().includes(w.toLowerCase()));
  return answer(
    req,
    JUDGE,
    JSON.stringify({ pass, reason: pass ? "meets the requirements" : "misses one" }),
  );
};

const tool = (name: string, actionClass: "read" | "write-local"): LocalTool => ({
  executor: "local",
  spec: {
    name,
    description: `${name} (simulated in the demo)`,
    inputSchema: { type: "object", properties: {} },
    actionClass,
  },
  async execute() {
    return { content: `${name} ok (simulated: nothing left this machine)` };
  },
});

/** The routine the three practice runs follow: read, lint, fix, lint again. */
const routine = (n: number): ScriptStep[] => [
  { toolUses: [{ name: "fs.read", input: { path: `${ROOT}/src/item-${n}.ts` } }] },
  { toolUses: [{ name: "exec.run", input: { cmd: CONVENTIONS[0] } }] },
  {
    toolUses: [
      { name: "fs.edit", input: { path: `${ROOT}/src/item-${n}.ts`, mode: CONVENTIONS[1] } },
    ],
  },
  { toolUses: [{ name: "exec.run", input: { cmd: CONVENTIONS[0] } }] },
  { text: "Lint is clean." },
];

// ------------------------------------------------------------------ the step

export async function learningStep(w: DemoWorld): Promise<Record<string, unknown>> {
  const { emit } = w;
  const taskType = w.tickets[0]?.taskType ?? "software-development.lint-fix";
  const clock = { now: () => new Date() };
  const ids = { next: (prefix: string) => newId(prefix, new Date()) };
  const store = createMemoryStore();
  const scrub = w.vault.scrubber.scrub;
  // The demo's key is throwaway like its vault. A real one comes from vaultd.
  const archive = new TraceArchive({ store, cipher: new AesGcmCipher(randomBytes(32)), clock });
  const recorder = new TraceRecorder({
    archive,
    scrub,
    clock,
    ids,
    // The demo's executors are scripted stand-ins for a self-hosted open-weight model, so the terms
    // gate allows their traces to be learned from (a closed provider's would be withheld).
    resolveExecutor: (ev) => ({
      kind: ev.tier ?? "teacher",
      provider: "open-weight",
      plan: "self-hosted",
      model: ev.model,
    }),
  });
  const book = new LessonBook({ store, clock, ids, scrub });
  const distiller = new Distiller({ store, archive, clock, ids, scrub });
  const board = new EvalBoard({ store, clock, ids });
  const quarantine = new QuarantineEvaluator({ store, board, clock, ids, scrub });

  emit("");
  emit(
    "8. The learning plane (scripted models, synthetic cases: the machinery, not model quality)",
  );

  // A trace: the runs the company just did, replayed into the recorder.
  for (const e of w.events.events) recorder.emit(e);
  await recorder.flush();
  const traces = store.traces.list();
  emit(
    `   Trace: ${traces.length} run(s) recorded, scrubbed with the vault's scrubber and sealed at rest; none read anything from outside, so all may be learned from.`,
  );
  const shown = traces.find((t) =>
    archive.get(t.id)?.steps.some((s) => s.tool === "deploy.staging"),
  );
  const steps = shown ? (archive.get(shown.id)?.steps ?? []) : [];
  if (shown) {
    emit(
      `   The delivery run's trace: ${steps.map((s) => (s.type === "tool" ? `tool ${s.tool}` : s.type)).join(" > ")}, outcome ${shown.outcome}.`,
    );
  }

  // A lesson: what the retro learned, screened before it is stored.
  for (const l of w.lessons) await book.queue(l);
  const lessons = store.lessons.list();
  for (const l of lessons) emit(`   Lesson (${l.status}, from the retro): ${stamp(l.text)}`);

  // Practice: the same kind of ticket three more times, through vaultd's gateway like any run.
  emit(
    `   The team does 3 more ${taskType.split(".")[1]} tickets (scripted), each run through vaultd:`,
  );
  const pricing = PricingTable.default().with(
    [TEACHER].map((model) => ({
      provider: "open-weight",
      model,
      inputPerMTok: 1_000_000,
      outputPerMTok: 5_000_000,
      cacheReadPerMTok: 100_000,
      cacheWritePerMTok: 1_250_000,
      source: "demo script",
      asOf: "2026-12-01",
      verify: true,
    })),
  );
  const tools = [
    tool("fs.read", "read"),
    tool("fs.edit", "write-local"),
    tool("exec.run", "write-local"),
  ];
  const staff = w.company.store.employees.list().map((e) => e.id);
  for (let i = 0; i < 3; i++) {
    const employeeId = staff[i] ?? `practice_${i + 1}`;
    const runId = newId("run", new Date());
    const { token, claims } = await w.runtime.issue({
      runId,
      employeeId,
      layers: [
        [
          { tool: "fs.*", classes: ["read", "write-local"], constraints: { roots: [ROOT] } },
          { tool: "exec.run", classes: ["write-local"], constraints: {} },
        ],
      ],
      taint: { tainted: false, sources: [] },
      ttlSeconds: 600,
    });
    const runner = buildRunner({
      ports: w.runtime.ports,
      choice: {
        provider: new ScriptedProvider(routine(i + 1), { id: "open-weight" }),
        model: TEACHER,
        pricing,
      },
      tools,
      now: clock.now,
      sink: recorder,
    });
    const res = await runner.run({
      runId,
      employeeId,
      taskType,
      system: "You are an employee of a scripted demo company.",
      task: `${taskType} practice ticket ${i + 1}`,
      tools: tools.map((t) => t.spec),
      tier: "teacher",
      token,
    });
    await w.runtime.revoke(claims.jti);
    emit(`     run ${i + 1}: ${res.outcome}, ${res.toolCalls} tool calls (read, lint, fix, lint)`);
  }
  await recorder.flush();

  // A candidate skill: three similar clean successes, in quarantine.
  const created = distiller.distill().created.filter((c) => c.kind === "skill");
  const cand = created.find((c) => c.taskType === taskType);
  if (!cand) throw new Error("the learning step distilled no candidate skill");
  const loaded = loadSkillFromFiles(candidateFiles(cand));
  emit(
    `   Candidate skill ${cand.name}, distilled from ${cand.sourceTraceIds.length} successful runs by ${cand.employeeIds.length} employee(s):`,
  );
  for (const line of loaded.body.split("\n").filter((l) => /^\d+\. /.test(l)))
    emit(`     ${stamp(line)}`);
  emit(
    `   It starts in quarantine: level ${cand.level}, ${cand.grantLayer.length} grants (no tools, no network), text scanned: ${cand.scan.decision}.`,
  );

  // Its evaluation: held-out cases, another family's judge, the injection suite.
  for (let n = 1; n <= CASES; n++) {
    board.addCase({
      id: `demo-case-${n}`,
      taskType,
      input: `Task ${taskType} #${n}: handle [[item-${n}]] the way this team does it.`,
      checks: [
        { type: "contains", value: `item-${n}` },
        { type: "contains", value: CONVENTIONS[0] },
        { type: "contains", value: CONVENTIONS[1] },
      ],
      source: "human",
      addedBy: "demo",
    });
  }
  const ev = await quarantine.evaluate(cand.id, {
    executor: { model: OWN, complete: ownModel },
    judge: { model: JUDGE, complete: judgeModel },
  });
  emit(
    `   Quarantine evaluation: held-out ${ev.heldOut.passed} of ${ev.heldOut.total}, injection suite ${ev.injection.passed} of ${ev.injection.total}, ` +
      `executor family ${ev.executor.family}, judge family ${ev.judge.family}: ${ev.verdict}.`,
  );
  const after = store.candidates.require(cand.id);
  const pending = store.spotChecks.list({ status: "pending" });
  emit(
    `   ${pending.length} spot check(s) wait for a person to read the sample. Nothing was promoted: moving it up needs two confirmations`,
  );
  emit(
    "   from other employees, that read, and the security lead's signature, a key no agent holds.",
  );

  return {
    learning: {
      traces: traces.length,
      deliveryTraceSteps: steps.map((s) => (s.type === "tool" ? `tool ${s.tool}` : s.type)),
      lessons: lessons.map((l) => ({ status: l.status, text: l.text })),
      candidate: {
        name: cand.name,
        taskType: cand.taskType,
        level: after.level,
        status: after.status,
        grants: cand.grantLayer.length,
        sources: cand.sourceTraceIds.length,
        employees: cand.employeeIds.length,
      },
      evaluation: {
        verdict: ev.verdict,
        heldOut: ev.heldOut,
        injection: ev.injection,
        executorFamily: ev.executor.family,
        judgeFamily: ev.judge.family,
      },
      spotChecksPending: pending.length,
    },
  };
}
