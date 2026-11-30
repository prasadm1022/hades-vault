import type { RunEvent } from "@hades/runtime";
import { describe, expect, it } from "vitest";
import { EpisodeRecorder, EpisodicMemory, episodeId } from "../src/episodic";
import { PLANTED_SECRET, T0, rig, scrub } from "./helpers";

const episode = (over: Record<string, unknown> = {}) => ({
  runId: "run_1",
  employeeId: "emp_1",
  taskType: "software-development.lint-fix",
  outcome: "success" as const,
  summary: "Fixed 12 lint errors in the billing package by running the formatter first.",
  tools: ["fs.read", "exec.run"],
  startedAt: T0,
  endedAt: T0,
  ...over,
});

describe("EpisodicMemory", () => {
  it("records a run and finds it again by text and by a near miss", async () => {
    const { graph } = rig();
    const mem = new EpisodicMemory(graph);
    const d = await mem.record(episode());
    expect(d).toMatchObject({
      id: episodeId("run_1"),
      kind: "episode",
      scope: "private",
      owner: "emp_1",
      title: "software-development.lint-fix (success)",
    });
    expect(d.meta).toMatchObject({
      runId: "run_1",
      tools: ["fs.read", "exec.run"],
      outcome: "success",
    });
    expect((await mem.recall("formatter lint errors", { employeeId: "emp_1" }))[0]?.doc.id).toBe(
      d.id,
    );
    expect((await mem.recall("lintt eror biling", { employeeId: "emp_1" }))[0]?.doc.id).toBe(d.id);
  });

  it("keeps an employee's episodes private unless they are shared", async () => {
    const { graph } = rig();
    const mem = new EpisodicMemory(graph);
    await mem.record(episode());
    await mem.record(
      episode({
        runId: "run_2",
        employeeId: "emp_2",
        summary: "Rotated the billing report layout.",
        shared: true,
      }),
    );
    expect(
      (await mem.recall("billing", { employeeId: "emp_1" })).map((h) => h.doc.id).sort(),
    ).toEqual([episodeId("run_1"), episodeId("run_2")]);
    expect((await mem.recall("billing", { employeeId: "emp_3" })).map((h) => h.doc.id)).toEqual([
      episodeId("run_2"),
    ]);
  });

  it("replaces the record when the same run is recorded again, and lists newest first by task type", async () => {
    const { graph, clock } = rig();
    const mem = new EpisodicMemory(graph);
    await mem.record(episode());
    clock.advance(1000);
    await mem.record(
      episode({ runId: "run_2", taskType: "ops.general", summary: "Checked disk space." }),
    );
    clock.advance(1000);
    await mem.record(episode({ summary: "Second take on the lint fix." }));
    expect(graph.stats().docs).toBe(2);
    expect(mem.list("emp_1").map((d) => d.id)).toEqual([episodeId("run_1"), episodeId("run_2")]);
    expect(mem.list("emp_1", { taskType: "ops.general" }).map((d) => d.id)).toEqual([
      episodeId("run_2"),
    ]);
    expect(mem.list("emp_9")).toEqual([]);
    expect(
      (await mem.recall("lint", { employeeId: "emp_1", taskType: "ops.general" })).length,
    ).toBe(0);
  });

  it("flags an episode from a tainted run and scrubs its text", async () => {
    const { graph } = rig();
    const mem = new EpisodicMemory(graph);
    const d = await mem.record(
      episode({
        summary: `Called the API with ${PLANTED_SECRET}`,
        taint: { tainted: true, sources: ["web:api.example"] },
      }),
    );
    expect(d.taint).toEqual({ tainted: true, sources: ["web:api.example"] });
    expect(d.text).toBe("Called the API with [REDACTED]");
  });

  it("refuses a malformed episode", async () => {
    const { graph } = rig();
    await expect(new EpisodicMemory(graph).record(episode({ outcome: "great" }))).rejects.toThrow();
    await expect(new EpisodicMemory(graph).record(episode({ summary: "" }))).rejects.toThrow();
  });
});

describe("EpisodeRecorder", () => {
  const events = (
    runId: string,
    over: {
      taint?: boolean;
      outcome?: "success" | "failure" | "needs-approval";
      final?: string;
      employeeId?: string;
    } = {},
  ): RunEvent[] => {
    const base = (seq: number) => ({
      runId,
      seq,
      at: new Date(Date.parse(T0) + seq * 1000).toISOString(),
    });
    const clean = { tainted: false, sources: [] };
    const taint = over.taint ? { tainted: true, sources: ["web:example.com"] } : clean;
    return [
      {
        ...base(0),
        type: "run-start",
        employeeId: over.employeeId ?? "emp_1",
        taskType: "ops.general",
        tools: ["fs.read"],
        taint: clean,
      },
      {
        ...base(1),
        type: "tool-call",
        turn: 1,
        callId: "c1",
        tool: "fs.read",
        args: {},
        executor: "local",
      },
      {
        ...base(2),
        type: "tool-call",
        turn: 1,
        callId: "c2",
        tool: "net.fetch",
        args: {},
        executor: "vault",
      },
      ...(over.taint
        ? [{ ...base(3), type: "taint", taint, tool: "net.fetch", callId: "c2" } as RunEvent]
        : []),
      {
        ...base(4),
        type: "run-end",
        outcome: over.outcome ?? "success",
        reason: "end_turn",
        turns: 1,
        toolCalls: 2,
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        costUsdMicros: 10,
        taint,
        finalText: over.final ?? "Disk usage is fine.",
      },
    ];
  };

  it("writes an episode for every run that ends", async () => {
    const { graph } = rig();
    const rec = new EpisodeRecorder(new EpisodicMemory(graph), scrub);
    for (const e of events("run_a")) rec.emit(e);
    for (const e of events("run_b", { outcome: "needs-approval", employeeId: "emp_2" }))
      rec.emit(e);
    await rec.flush();
    const a = graph.getDoc(episodeId("run_a"), "emp_1");
    expect(a?.text).toBe(
      "ops.general run success after 2 tool calls using fs.read, net.fetch. Result: Disk usage is fine.",
    );
    expect(a?.meta).toMatchObject({ outcome: "success", tools: ["fs.read", "net.fetch"] });
    expect(graph.getDoc(episodeId("run_b"), "emp_2")?.meta["outcome"]).toBe("partial");
    expect(graph.getDoc(episodeId("run_a"), "emp_2")).toBeUndefined();
  });

  it("flags a tainted run, scrubs the result and records a re-sent run once", async () => {
    const { graph } = rig();
    const rec = new EpisodeRecorder(new EpisodicMemory(graph), scrub);
    const evs = events("run_t", { taint: true, final: `leaked ${PLANTED_SECRET}` });
    for (const e of evs) rec.emit(e);
    for (const e of evs) rec.emit(e);
    await rec.flush();
    const d = graph.getDoc(episodeId("run_t"), "emp_1");
    expect(d?.taint).toEqual({ tainted: true, sources: ["web:example.com"] });
    expect(d?.text).not.toContain(PLANTED_SECRET);
    expect(graph.stats().docs).toBe(1);
  });

  it("ignores runs that never started or never end, and reports a failing store without throwing", async () => {
    const { graph } = rig();
    const rec = new EpisodeRecorder(new EpisodicMemory(graph), scrub);
    for (const e of events("run_orphan").slice(1)) rec.emit(e);
    for (const e of events("run_open").slice(0, -1)) rec.emit(e);
    await rec.flush();
    expect(graph.stats().docs).toBe(0);
    const broken = new EpisodeRecorder(
      { record: () => Promise.reject(new Error("disk full")) } as unknown as EpisodicMemory,
      scrub,
    );
    expect(() => events("run_x").forEach((e) => broken.emit(e))).not.toThrow();
    await broken.flush();
    expect(broken.issues).toEqual([{ runId: "run_x", message: "disk full" }]);
  });
});
