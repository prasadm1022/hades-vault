import {
  SkillManifest,
  Trace,
  type AuditPort,
  type ClockPort,
  type IdPort,
  type ModelPort,
  type ModelTier,
  type ProviderRequest,
  type Taint,
  type TraceStep,
} from "@hades/schemas";
import type { RunEvent } from "@hades/runtime";
import { computeContentHash, serializeSkillMd } from "@hades/skills";
import { AesGcmCipher, TraceArchive } from "../src/archive";
import type { CandidateRecord } from "../src/records";
import { createMemoryStore, type LearningStore } from "../src/store";
import { TraceRecorder } from "../src/recorder";
import type { Scrub } from "../src/util";

export interface FakeClock extends ClockPort {
  advance(ms: number): void;
  set(iso: string): void;
  iso(): string;
}

export const T0 = "2026-12-01T00:00:00.000Z";

export function fakeClock(start = T0): FakeClock {
  let t = Date.parse(start);
  return {
    now: () => new Date(t),
    advance: (ms) => {
      t += ms;
    },
    set: (iso) => {
      t = Date.parse(iso);
    },
    iso: () => new Date(t).toISOString(),
  };
}

/** Sequential ids that sort the way they were created: `trace_000001`, `lesson_000002`, ... */
export function fakeIds(): IdPort {
  let n = 0;
  return { next: (prefix) => `${prefix}_${String(++n).padStart(6, "0")}` };
}

/** Built from parts so no complete token-shaped literal sits in the source. */
export const PLANTED_SECRET = ["sk", "live", "Qw3rTy8UiOp2AsDf5GhJk9Lz"].join("_");
export const PLANTED_PASSWORD = ["hunter", "2", "correct", "horse"].join("-");

/** Like the vault's scrubber: it knows the stored secret values and replaces them everywhere. */
export const makeScrub =
  (...secrets: string[]): Scrub =>
  (text) => {
    let out = text;
    for (const s of [PLANTED_SECRET, PLANTED_PASSWORD, ...secrets])
      out = out.split(s).join("[REDACTED]");
    return out;
  };

export const KEY = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff);

export interface Rig {
  clock: FakeClock;
  ids: IdPort;
  store: LearningStore;
  archive: TraceArchive;
  scrub: Scrub;
}

export function makeRig(over: Partial<Rig> = {}): Rig {
  const clock = over.clock ?? fakeClock();
  const store = over.store ?? createMemoryStore();
  return {
    clock,
    ids: over.ids ?? fakeIds(),
    store,
    archive: over.archive ?? new TraceArchive({ store, cipher: new AesGcmCipher(KEY), clock }),
    scrub: over.scrub ?? makeScrub(),
  };
}

export const CLEAN: Taint = { tainted: false, sources: [] };

export interface ToolSpecInput {
  tool: string;
  args?: unknown;
  status?: "ok" | "error" | "denied" | "needs-approval";
  summary?: string;
  tainted?: boolean;
}

export interface RunInput {
  runId?: string;
  employeeId?: string;
  ticketId?: string;
  taskType?: string;
  provider?: string;
  model?: string;
  tier?: ModelTier;
  tools?: ToolSpecInput[];
  outcome?: "success" | "failure" | "aborted" | "needs-approval" | "budget-exceeded";
  finalText?: string;
  taint?: Taint;
  costUsdMicros?: number;
  startAt?: string;
  guard?: { reason: string; tool: string; failures: number };
}

let runCounter = 0;

/** A run's event stream the way the runtime emits it: start, model call, tool calls and results, end. */
export function runEvents(input: RunInput = {}): RunEvent[] {
  const runId = input.runId ?? `run_${String(++runCounter).padStart(4, "0")}`;
  const start = Date.parse(input.startAt ?? T0);
  let seq = 0;
  const at = (): string => new Date(start + seq * 1000).toISOString();
  const base = () => ({ runId, seq: seq++, at: at() });
  const tools = input.tools ?? [
    { tool: "fs.read", args: { path: "src/a.ts" } },
    { tool: "fs.edit", args: { path: "src/a.ts" } },
    { tool: "exec.run", args: { cmd: "npm test" } },
  ];
  const taint = input.taint ?? CLEAN;
  const out: RunEvent[] = [];
  out.push({
    ...base(),
    type: "run-start",
    employeeId: input.employeeId ?? "emp_1",
    ...(input.ticketId ? { ticketId: input.ticketId } : {}),
    taskType: input.taskType ?? "software-development.lint-fix",
    ...(input.tier ? { tier: input.tier } : {}),
    tools: tools.map((t) => t.tool),
    taint: CLEAN,
  });
  out.push({
    ...base(),
    type: "model-call",
    turn: 1,
    provider: input.provider ?? "open-weight",
    model: input.model ?? "qwen-coder",
    tier: input.tier ?? "teacher",
    ok: true,
    stopReason: "tool_use",
    toolUses: tools.length,
  });
  tools.forEach((t, i) => {
    const callId = `call_${i}`;
    out.push({
      ...base(),
      type: "tool-call",
      turn: 1,
      callId,
      tool: t.tool,
      args: t.args ?? {},
      executor: "local",
    });
    out.push({
      ...base(),
      type: "tool-result",
      turn: 1,
      callId,
      tool: t.tool,
      status: t.status ?? "ok",
      summary: t.summary ?? `${t.tool} done`,
      tainted: t.tainted ?? false,
      durationMs: 5,
    });
  });
  if (input.guard) out.push({ ...base(), type: "guard", ...input.guard });
  if (taint.tainted)
    out.push({ ...base(), type: "taint", taint, tool: "net.fetch", callId: "call_t" });
  out.push({
    ...base(),
    type: "run-end",
    outcome: input.outcome ?? "success",
    reason: "end_turn",
    turns: 1,
    toolCalls: tools.length,
    usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
    costUsdMicros: input.costUsdMicros ?? 1500,
    taint,
    finalText: input.finalText ?? "done",
  });
  return out;
}

/** Record one run through a recorder and return the trace id that was stored. */
export function recordRun(rec: TraceRecorder, store: LearningStore, input: RunInput = {}): string {
  const events = runEvents(input);
  for (const e of events) rec.emit(e);
  const runId = events[0]?.runId as string;
  const row = store.traces.list({ runId })[0];
  if (!row) throw new Error(`run ${runId} was not recorded`);
  return row.id;
}

/** A hand-made valid trace (it does not go through the recorder, so tests can plant text in it). */
export function makeTrace(over: Partial<Trace> & { tools?: string[] } = {}): Trace {
  const { tools, ...rest } = over;
  const steps: TraceStep[] = (tools ?? ["fs.read", "fs.edit", "exec.run"]).map((tool, index) => ({
    index,
    type: "tool" as const,
    summary: `${tool} ok`,
    tool,
    args: {},
    resultSummary: `${tool} done`,
    tainted: false,
    at: T0,
  }));
  return Trace.parse({
    schemaVersion: 1,
    id: "trace_x1",
    runId: "run_x1",
    employeeId: "emp_1",
    taskType: "software-development.lint-fix",
    executor: { kind: "own", provider: "hades-own", plan: "any", model: "own-1" },
    steps,
    outcome: "success",
    cost: { inputTokens: 10, outputTokens: 5, usdMicros: 100 },
    taint: CLEAN,
    trainingAllowed: true,
    scrubbed: true,
    startedAt: T0,
    endedAt: T0,
    ...rest,
  });
}

export interface Audited {
  actor: string;
  action: string;
  subject?: string;
  data?: Record<string, unknown>;
}

export const fakeAudit = (): AuditPort & { entries: Audited[] } => {
  const entries: Audited[] = [];
  return {
    entries,
    append: async (e) => {
      entries.push(e);
      return { seq: entries.length } as never;
    },
  };
};

type Reply = string | Error | ((req: ProviderRequest) => string);

/** A ModelPort that answers from a script (the last reply repeats) and records every call it gets. */
export function scriptedModel(replies: Reply[], model = "judge-1") {
  const calls: { req: ProviderRequest; ctx: Parameters<ModelPort["complete"]>[1] }[] = [];
  let i = 0;
  const port: ModelPort = {
    async complete(req, ctx) {
      calls.push({ req, ctx });
      const r = replies[Math.min(i++, replies.length - 1)] ?? "";
      if (r instanceof Error) throw r;
      const text = typeof r === "function" ? r(req) : r;
      return {
        model,
        message: { role: "assistant", content: [{ type: "text", text }] },
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    },
  };
  return { port, calls };
}

/** A valid quarantined skill candidate with an empty grant layer. */
export function skillCandidate(
  over: Partial<CandidateRecord> & { body?: string } = {},
): CandidateRecord {
  const { body, ...rest } = over;
  const manifest = SkillManifest.parse({
    name: "lint-fix-abc12345",
    description: "Routine distilled from 3 successful runs.",
    version: "0.1.0",
    license: "MIT",
    taskTypes: ["software-development.lint-fix"],
  });
  const skillMd = serializeSkillMd(manifest, body ?? "# Lint fix\n\n1. `fs.read`\n2. `fs.edit`\n");
  return {
    id: "cand_000001",
    kind: "skill",
    taskType: "software-development.lint-fix",
    name: manifest.name,
    level: "quarantine",
    status: "quarantine",
    clusterKey: "c".repeat(64),
    signature: ["fs.read", "fs.edit"],
    sourceTraceIds: ["trace_a", "trace_b", "trace_c"],
    employeeIds: ["emp_1", "emp_2", "emp_3"],
    manifest,
    skillMd,
    contentHash: computeContentHash([
      { path: "SKILL.md", bytes: new TextEncoder().encode(skillMd) },
    ]),
    grantLayer: [],
    scan: { decision: "allow", rules: [] },
    omittedFragments: 0,
    createdAt: T0,
    updatedAt: T0,
    ...rest,
  };
}
