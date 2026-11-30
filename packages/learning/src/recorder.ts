import type {
  ModelCallEvent,
  RunEndEvent,
  RunEvent,
  RunEventSink,
  RunStartEvent,
} from "@hades/runtime";
import {
  Trace,
  mergeTaint,
  type AuditPort,
  type ClockPort,
  type Executor,
  type IdPort,
  type Taint,
  type TraceStep,
} from "@hades/schemas";
import { ZodError } from "zod";
import type { TraceArchive } from "./archive";
import { DEFAULT_TERMS, type TermsTable } from "./terms";
import { clip, scrubDeep, type Scrub } from "./util";

/*
 * HV-070: turns the run event stream into scrubbed traces (schema v1) and stores them sealed.
 *
 * The recorder is a RunEventSink, so the agent loop never knows it exists. It never throws into the
 * run: a failure drops that one trace and is reported through `issues` and the audit log.
 *
 * What a trace may be used for is decided here, once, and written on the trace:
 * - The provider-terms gate (HV-005) is asked about every model that served the run. If any of them
 *   is blocked, the content is withheld: the stored body has no steps, only metadata (outcome, cost,
 *   executor), because the metadata is operational and the steps would be training material.
 * - A tainted run is stored (the reviewer holds its lessons) but is never marked as training data.
 */

const MAX_SUMMARY = 500;
const MAX_ARGS_JSON = 2000;
const MAX_FINAL = 1000;

/** One short line for an error; a validation error names the first bad field, never the value. */
const describe = (e: unknown): string => {
  if (e instanceof ZodError) {
    const i = e.issues[0];
    return `invalid trace at ${i?.path.join(".") || "(root)"}`;
  }
  return e instanceof Error ? e.message : "unknown";
};

type ToolStatus = "ok" | "error" | "denied" | "needs-approval";

/** Tool steps are summarised as `<tool> <status>`; this reads the status back (the reviewer uses it). */
export function toolStatus(
  step: Pick<TraceStep, "type" | "summary" | "tool">,
): ToolStatus | "called" | undefined {
  if (step.type !== "tool" || !step.tool) return undefined;
  const m = /\s(ok|error|denied|needs-approval|called)$/.exec(step.summary);
  return m ? (m[1] as ToolStatus | "called") : undefined;
}

const OUTCOMES: Record<RunEndEvent["outcome"], Trace["outcome"]> = {
  success: "success",
  failure: "failure",
  aborted: "aborted",
  "needs-approval": "partial",
  "budget-exceeded": "partial",
};

type Draft = Omit<TraceStep, "index">;
type Seen = Executor & { count: number };

interface Buf {
  start: RunStartEvent;
  steps: Draft[];
  calls: Map<string, Draft>;
  models: Map<string, Seen>;
  taint: Taint;
  omitted: number;
}

export interface RecorderOptions {
  archive: TraceArchive;
  /** The vault's scrubber. Everything that goes into a trace passes through it. */
  scrub: Scrub;
  clock: ClockPort;
  ids: IdPort;
  /** Defaults to the shipped table, where every closed provider is blocked. */
  terms?: TermsTable;
  /** Plan label per provider id (`{ "claude-code": "api" }`). A provider without one has plan "unknown". */
  plans?: Record<string, string>;
  /** Full control over what a model-call event means as an executor. */
  resolveExecutor?: (ev: ModelCallEvent) => Executor;
  audit?: AuditPort;
  /** Runs held in memory at once; the oldest is dropped past this. */
  maxOpenRuns?: number;
  /** Steps kept per run; later ones are counted in a note. */
  maxSteps?: number;
}

export interface RecorderIssue {
  runId: string;
  message: string;
}

export class TraceRecorder implements RunEventSink {
  /** Runs that were not recorded, and why. Bounded. */
  readonly issues: RecorderIssue[] = [];
  private readonly open = new Map<string, Buf>();
  private readonly pending: Promise<unknown>[] = [];
  private readonly terms: TermsTable;
  private readonly plans: Record<string, string>;
  private readonly maxOpen: number;
  private readonly maxSteps: number;

  constructor(private readonly o: RecorderOptions) {
    this.terms = o.terms ?? DEFAULT_TERMS;
    this.plans = Object.fromEntries(
      Object.entries(o.plans ?? {}).map(([k, v]) => [k.trim().toLowerCase(), v]),
    );
    this.maxOpen = o.maxOpenRuns ?? 1000;
    this.maxSteps = o.maxSteps ?? 400;
  }

  emit(event: RunEvent): void {
    try {
      this.handle(event);
    } catch (e) {
      this.drop(event.runId, `recorder error: ${describe(e)}`);
    }
  }

  /** Wait for audit entries written so far. Tests and shutdown call this. */
  async flush(): Promise<void> {
    await Promise.allSettled(this.pending.splice(0));
  }

  /** Forget a run that will never end (a crashed worker). Nothing is recorded for it. */
  abandon(runId: string): void {
    this.open.delete(runId);
  }

  private handle(ev: RunEvent): void {
    if (ev.type === "run-start") {
      if (this.open.size >= this.maxOpen && !this.open.has(ev.runId)) {
        const oldest = this.open.keys().next().value as string;
        this.open.delete(oldest);
        this.drop(oldest, "dropped: too many runs open at once");
      }
      this.open.set(ev.runId, {
        start: ev,
        steps: [],
        calls: new Map(),
        models: new Map(),
        taint: ev.taint,
        omitted: 0,
      });
      return;
    }
    const b = this.open.get(ev.runId);
    if (!b) return; // No run-start was seen: there is no employee or task type to record against.
    switch (ev.type) {
      case "model-call": {
        const e = this.executorOf(ev);
        const key = [e.kind, e.provider, e.plan, e.model].join("|");
        const seen = b.models.get(key);
        if (seen) seen.count++;
        else b.models.set(key, { ...e, count: 1 });
        this.push(b, {
          type: "model",
          summary: `model call ${ev.turn}: ${ev.provider}/${ev.model} ${ev.ok ? `stop=${ev.stopReason ?? "?"}` : "failed"}`,
          tainted: false,
          at: ev.at,
        });
        return;
      }
      case "tool-call": {
        const d = this.push(b, {
          type: "tool",
          summary: `${ev.tool} called`,
          tool: ev.tool,
          args: this.clipArgs(ev.args),
          tainted: false,
          at: ev.at,
        });
        if (d) b.calls.set(ev.callId, d);
        return;
      }
      case "tool-result": {
        const d = b.calls.get(ev.callId);
        const status = `${ev.tool} ${ev.status}`;
        if (d) {
          d.summary = this.text(status);
          d.resultSummary = this.text(ev.summary);
          d.tainted = ev.tainted;
          b.calls.delete(ev.callId);
        } else {
          this.push(b, {
            type: "tool",
            summary: this.text(status),
            tool: ev.tool,
            resultSummary: this.text(ev.summary),
            tainted: ev.tainted,
            at: ev.at,
          });
        }
        return;
      }
      case "approval":
        this.push(b, {
          type: "approval",
          summary: `approval ${ev.status} for ${ev.tool} (card ${ev.cardId})`,
          tool: ev.tool,
          tainted: false,
          at: ev.at,
        });
        return;
      case "taint":
        b.taint = mergeTaint(b.taint, ev.taint);
        this.push(b, {
          type: "note",
          summary: `taint grew via ${ev.tool}: ${ev.taint.sources.join(", ")}`,
          tainted: true,
          at: ev.at,
        });
        return;
      case "guard":
        this.push(b, {
          type: "note",
          summary: `guard stopped the run: ${ev.reason} (${ev.tool}, ${ev.failures} failures)`,
          tainted: false,
          at: ev.at,
        });
        return;
      case "compaction":
        this.push(b, {
          type: "note",
          summary: `context compacted: ${ev.tokensBefore} to ${ev.tokensAfter} tokens`,
          tainted: false,
          at: ev.at,
        });
        return;
      case "usage":
        return; // The run-end event carries the final totals.
      case "run-end":
        this.open.delete(ev.runId);
        this.finish(b, ev);
        return;
    }
  }

  private executorOf(ev: ModelCallEvent): Executor {
    if (this.o.resolveExecutor) return this.o.resolveExecutor(ev);
    return {
      kind: ev.tier ?? "teacher",
      provider: ev.provider,
      plan: this.plans[ev.provider.trim().toLowerCase()] ?? "unknown",
      model: ev.model,
    };
  }

  private text(s: string, max = MAX_SUMMARY): string {
    return clip(this.o.scrub(s), max);
  }

  private clipArgs(args: unknown): unknown {
    const scrubbed = scrubDeep(args, this.o.scrub);
    const json = JSON.stringify(scrubbed) ?? "null";
    return json.length > MAX_ARGS_JSON ? { clipped: true, chars: json.length } : scrubbed;
  }

  private push(b: Buf, d: Draft): Draft | undefined {
    if (b.steps.length >= this.maxSteps) {
      b.omitted++;
      return undefined;
    }
    const step = { ...d, summary: this.text(d.summary) };
    b.steps.push(step);
    return step;
  }

  private finish(b: Buf, end: RunEndEvent): void {
    const { start } = b;
    const taint = mergeTaint(mergeTaint(start.taint, b.taint), end.taint);
    const seen = [...b.models.values()];
    const primary: Executor = seen.length
      ? (() => {
          const top = seen.reduce((a, c) => (c.count > a.count ? c : a));
          return { kind: top.kind, provider: top.provider, plan: top.plan, model: top.model };
        })()
      : { kind: start.tier ?? "teacher", provider: "none", plan: "none", model: "none" };

    // Every model that served the run must be allowed; one blocked executor withholds the content.
    let gateReason: string | undefined;
    if (seen.length === 0) gateReason = "no model call was recorded for this run";
    for (const e of seen) {
      const d = this.terms.canRecord(e);
      if (!d.allowed) {
        gateReason = d.reason;
        break;
      }
    }
    const withheld = gateReason !== undefined;
    const reasons = [
      gateReason,
      taint.tainted
        ? `run read content from outside the trust boundary (${taint.sources.join(", ") || "unknown source"})`
        : undefined,
    ].filter((r): r is string => r !== undefined);

    const startedAt = start.at;
    const endedAt = end.at;
    const steps: TraceStep[] = withheld
      ? [
          {
            index: 0,
            type: "note",
            summary: this.text(`content withheld by the provider-terms gate: ${gateReason}`),
            tainted: false,
            at: endedAt,
          },
        ]
      : [
          ...b.steps,
          ...(b.omitted
            ? [
                {
                  type: "note" as const,
                  summary: `${b.omitted} further steps omitted`,
                  tainted: false,
                  at: endedAt,
                },
              ]
            : []),
          {
            type: "note" as const,
            summary: `final: ${this.text(end.finalText, MAX_FINAL)}`,
            tainted: taint.tainted,
            at: endedAt,
          },
        ].map((s, index) => ({ ...s, index }) as TraceStep);

    const draft = scrubDeep(
      {
        schemaVersion: 1,
        id: this.o.ids.next("trace"),
        runId: end.runId,
        ...(start.ticketId ? { ticketId: start.ticketId } : {}),
        employeeId: start.employeeId,
        taskType: start.taskType,
        executor: primary,
        steps,
        outcome: OUTCOMES[end.outcome],
        cost: {
          inputTokens: end.usage.inputTokens,
          outputTokens: end.usage.outputTokens,
          usdMicros: Math.round(end.costUsdMicros),
        },
        taint: { tainted: taint.tainted, sources: taint.sources },
        trainingAllowed: reasons.length === 0,
        ...(reasons.length ? { trainingBlockReason: this.text(reasons.join("; ")) } : {}),
        scrubbed: true,
        startedAt,
        endedAt,
      },
      this.o.scrub,
    );
    const trace = Trace.parse(draft);

    // Defence in depth: scrubbing the finished document must change nothing. If it does, something
    // slipped past the leaf-by-leaf pass and the trace is not stored.
    const json = JSON.stringify(trace);
    if (this.o.scrub(json) !== json) {
      this.drop(end.runId, "scrubber still found something to redact in the finished trace");
      return;
    }
    const rec = this.o.archive.put(trace, { contentWithheld: withheld });
    this.audit("learning.trace.recorded", end.runId, {
      traceId: rec.id,
      taskType: trace.taskType,
      outcome: trace.outcome,
      trainingAllowed: trace.trainingAllowed,
      contentWithheld: withheld,
      ...(trace.trainingBlockReason ? { reason: trace.trainingBlockReason } : {}),
    });
  }

  private drop(runId: string, message: string): void {
    const m = this.text(message, 200);
    this.issues.push({ runId, message: m });
    if (this.issues.length > 100) this.issues.shift();
    this.audit("learning.trace.dropped", runId, { reason: m });
  }

  private audit(action: string, subject: string, data: Record<string, unknown>): void {
    const a = this.o.audit;
    if (!a) return;
    try {
      this.pending.push(
        a.append({ actor: "learning", action, subject, data }).catch(() => undefined),
      );
    } catch {
      // Audit trouble must never reach the run.
    }
  }
}
