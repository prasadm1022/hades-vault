import type { RunEndEvent, RunEvent, RunEventSink } from "@hades/runtime";
import { mergeTaint, type Taint } from "@hades/schemas";
import { z } from "zod";
import type { Doc, Hit, KnowledgeGraph, Scrub } from "./graph";

/*
 * Episodic memory: one short record of every run, private to the employee who did it, found later by
 * text or by vector. The recorder is a RunEventSink, so the agent loop never knows it is there.
 * A run that read content from outside the trust boundary is recorded and flagged, and whoever reads
 * it back inherits the taint.
 */

export const EpisodeInput = z.object({
  runId: z.string().min(1).max(100),
  employeeId: z.string().min(1).max(128),
  ticketId: z.string().max(128).optional(),
  taskType: z.string().min(1).max(100),
  outcome: z.enum(["success", "failure", "aborted", "partial"]),
  summary: z.string().min(1).max(8000),
  tools: z.array(z.string().max(100)).max(100).default([]),
  startedAt: z.string(),
  endedAt: z.string(),
  taint: z
    .object({ tainted: z.boolean(), sources: z.array(z.string()).default([]) })
    .default({ tainted: false, sources: [] }),
  /** Visible to everyone instead of the employee alone. Default false. */
  shared: z.boolean().default(false),
});
export type EpisodeInput = z.input<typeof EpisodeInput>;

export const episodeId = (runId: string): string => `episode:${runId}`;

export class EpisodicMemory {
  constructor(private readonly graph: KnowledgeGraph) {}

  /** Record a run. Recording the same run again replaces its record. */
  async record(input: EpisodeInput): Promise<Doc> {
    const e = EpisodeInput.parse(input);
    return this.graph.putDoc({
      id: episodeId(e.runId),
      kind: "episode",
      scope: e.shared ? "shared" : "private",
      owner: e.employeeId,
      title: `${e.taskType} (${e.outcome})`,
      text: e.summary,
      tags: [e.taskType, e.outcome],
      meta: {
        runId: e.runId,
        ...(e.ticketId ? { ticketId: e.ticketId } : {}),
        taskType: e.taskType,
        outcome: e.outcome,
        tools: e.tools,
        startedAt: e.startedAt,
        endedAt: e.endedAt,
      },
      taint: e.taint,
    });
  }

  /** Episodes like `query`, from this employee's own history and the shared ones. */
  async recall(
    query: string,
    o: { employeeId: string; taskType?: string; limit?: number },
  ): Promise<Hit[]> {
    const hits = await this.graph.search(query, {
      viewer: o.employeeId,
      kinds: ["episode"],
      limit: (o.limit ?? 5) * (o.taskType ? 4 : 1),
    });
    return hits
      .filter((h) => !o.taskType || h.doc.meta["taskType"] === o.taskType)
      .slice(0, o.limit ?? 5);
  }

  /** The employee's latest episodes, newest first. */
  list(employeeId: string, o: { taskType?: string; limit?: number } = {}): Doc[] {
    return this.graph
      .episodesOf(employeeId, (o.limit ?? 20) * 4)
      .filter((d) => !o.taskType || d.meta["taskType"] === o.taskType)
      .slice(0, o.limit ?? 20);
  }
}

interface Open {
  employeeId: string;
  ticketId?: string;
  taskType: string;
  startedAt: string;
  taint: Taint;
  tools: string[];
  calls: number;
}

const OUTCOMES: Record<RunEndEvent["outcome"], "success" | "failure" | "aborted" | "partial"> = {
  success: "success",
  failure: "failure",
  aborted: "aborted",
  "needs-approval": "partial",
  "budget-exceeded": "partial",
};

/** Writes an episode for every run that ends. Never throws into the run. */
export class EpisodeRecorder implements RunEventSink {
  readonly issues: { runId: string; message: string }[] = [];
  private readonly open = new Map<string, Open>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly memory: EpisodicMemory,
    private readonly scrub: Scrub,
  ) {}

  emit(ev: RunEvent): void {
    try {
      this.handle(ev);
    } catch (e) {
      this.issue(ev.runId, e);
    }
  }

  /** Wait for episodes queued so far. */
  async flush(): Promise<void> {
    await this.queue;
  }

  private handle(ev: RunEvent): void {
    if (ev.type === "run-start") {
      this.open.set(ev.runId, {
        employeeId: ev.employeeId,
        ...(ev.ticketId ? { ticketId: ev.ticketId } : {}),
        taskType: ev.taskType,
        startedAt: ev.at,
        taint: ev.taint,
        tools: [],
        calls: 0,
      });
      return;
    }
    const run = this.open.get(ev.runId);
    if (!run) return;
    if (ev.type === "tool-call") {
      run.calls++;
      if (!run.tools.includes(ev.tool) && run.tools.length < 50) run.tools.push(ev.tool);
    } else if (ev.type === "taint") {
      run.taint = mergeTaint(run.taint, ev.taint);
    } else if (ev.type === "run-end") {
      this.open.delete(ev.runId);
      const taint = mergeTaint(run.taint, ev.taint);
      const used = run.tools.length ? ` using ${run.tools.join(", ")}` : "";
      const summary = this.scrub(
        `${run.taskType} run ${ev.outcome} after ${run.calls} tool calls${used}. Result: ${ev.finalText.slice(0, 1200) || "(no text)"}`,
      );
      const input: EpisodeInput = {
        runId: ev.runId,
        employeeId: run.employeeId,
        ...(run.ticketId ? { ticketId: run.ticketId } : {}),
        taskType: run.taskType,
        outcome: OUTCOMES[ev.outcome],
        summary,
        tools: run.tools,
        startedAt: run.startedAt,
        endedAt: ev.at,
        taint: { tainted: taint.tainted, sources: taint.sources },
      };
      this.queue = this.queue
        .then(() => this.memory.record(input))
        .catch((e) => this.issue(ev.runId, e));
    }
  }

  private issue(runId: string, e: unknown): void {
    this.issues.push({ runId, message: e instanceof Error ? e.message.slice(0, 200) : "unknown" });
    if (this.issues.length > 100) this.issues.shift();
  }
}
