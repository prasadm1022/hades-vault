/**
 * Run event stream. The agent loop emits these so the learning plane can build traces without
 * touching the loop. Every string that can carry tool output or model text is passed through the
 * run's scrubber before it is put in an event; events are safe to persist.
 *
 * Ordering guarantees for one run:
 * - `seq` starts at 0 and increases by one per event.
 * - The first event is `run-start` and the last is `run-end`, exactly once each, whatever the outcome.
 * - Each `tool-call` is followed (not necessarily immediately, calls can run in parallel) by exactly
 *   one `tool-result` with the same `callId`.
 */
import type { ModelTier, RunResult, StopReason, Taint, Usage } from "@hades/schemas";

interface Base {
  runId: string;
  seq: number;
  /** ISO timestamp from the injected clock. */
  at: string;
}

/** The run began. `tools` lists offered tool names (specs live in the run input). */
export interface RunStartEvent extends Base {
  type: "run-start";
  employeeId: string;
  ticketId?: string;
  taskType: string;
  tier?: ModelTier;
  tools: string[];
  taint: Taint;
}

/** One model call finished (successfully or not). */
export interface ModelCallEvent extends Base {
  type: "model-call";
  turn: number;
  provider: string;
  model: string;
  tier?: ModelTier;
  ok: boolean;
  stopReason?: StopReason;
  usage?: Usage;
  costUsdMicros?: number;
  /** Number of tool_use blocks the model asked for. */
  toolUses?: number;
  /** Scrubbed, clipped error message when `ok` is false. */
  error?: string;
}

/** The model asked for a tool. `args` are scrubbed (every string value). */
export interface ToolCallEvent extends Base {
  type: "tool-call";
  turn: number;
  callId: string;
  tool: string;
  args: unknown;
  /** "vault" for tools the gateway executes, "local" for tools the runtime executes. */
  executor: "vault" | "local";
}

/** How a tool call ended. `summary` is scrubbed and clipped. */
export interface ToolResultEvent extends Base {
  type: "tool-result";
  turn: number;
  callId: string;
  tool: string;
  status: "ok" | "error" | "denied" | "needs-approval";
  summary: string;
  tainted: boolean;
  durationMs: number;
}

/** An approval card was hit, waited on or decided. */
export interface ApprovalEvent extends Base {
  type: "approval";
  callId: string;
  tool: string;
  cardId: string;
  status: "pending" | "waiting" | "approved" | "denied" | "expired" | "consumed";
}

/** The run's taint grew. */
export interface TaintEvent extends Base {
  type: "taint";
  taint: Taint;
  /** Tool whose result caused the change. */
  tool: string;
  callId: string;
}

/** Cumulative usage and cost after a model call. */
export interface UsageEvent extends Base {
  type: "usage";
  usage: Usage;
  costUsdMicros: number;
}

/** Context was compacted; archived segment ids are retrievable with `search_archive`. */
export interface CompactionEvent extends Base {
  type: "compaction";
  archiveIds: string[];
  tokensBefore: number;
  tokensAfter: number;
}

/** A guard stopped the run (repeated identical failures). */
export interface GuardEvent extends Base {
  type: "guard";
  reason: string;
  tool: string;
  failures: number;
}

/** The run finished. Always the last event. `finalText` is scrubbed. */
export interface RunEndEvent extends Base {
  type: "run-end";
  outcome: RunResult["outcome"];
  /** Short machine-readable reason, e.g. "end_turn", "max-turns", "loop-guard", "provider-error". */
  reason: string;
  turns: number;
  toolCalls: number;
  usage: Usage;
  costUsdMicros: number;
  taint: Taint;
  finalText: string;
  pendingCardId?: string;
}

export type RunEvent =
  | RunStartEvent
  | ModelCallEvent
  | ToolCallEvent
  | ToolResultEvent
  | ApprovalEvent
  | TaintEvent
  | UsageEvent
  | CompactionEvent
  | GuardEvent
  | RunEndEvent;

export type RunEventType = RunEvent["type"];

export const RUN_EVENT_TYPES: readonly RunEventType[] = [
  "run-start",
  "model-call",
  "tool-call",
  "tool-result",
  "approval",
  "taint",
  "usage",
  "compaction",
  "guard",
  "run-end",
];

/** Event payload without the envelope fields the runner fills in. */
export type RunEventInput = RunEvent extends infer E
  ? E extends RunEvent
    ? Omit<E, "runId" | "seq" | "at">
    : never
  : never;

export interface RunEventSink {
  /** Must not throw; a throwing sink is caught and ignored so it cannot break a run. */
  emit(event: RunEvent): void;
}

/** Collects events in memory (tests, CLI summaries). */
export class MemoryEventSink implements RunEventSink {
  readonly events: RunEvent[] = [];
  emit(e: RunEvent): void {
    this.events.push(e);
  }
  ofType<T extends RunEventType>(type: T): Extract<RunEvent, { type: T }>[] {
    return this.events.filter((e): e is Extract<RunEvent, { type: T }> => e.type === type);
  }
}

export const NULL_SINK: RunEventSink = { emit: () => {} };

export const fanOut = (...sinks: RunEventSink[]): RunEventSink => ({
  emit: (e) => {
    for (const s of sinks) {
      try {
        s.emit(e);
      } catch {
        // A broken sink must not stop the others or the run.
      }
    }
  },
});

/** Apply a scrubber to every string inside a JSON-like value. */
export function scrubDeep(v: unknown, scrub: (s: string) => string, depth = 0): unknown {
  if (depth > 32) return "[depth limit]";
  if (typeof v === "string") return scrub(v);
  if (Array.isArray(v)) return v.map((x) => scrubDeep(x, scrub, depth + 1));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[scrub(k)] = scrubDeep(x, scrub, depth + 1);
    return out;
  }
  return v;
}
