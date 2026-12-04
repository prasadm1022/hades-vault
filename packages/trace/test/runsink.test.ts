import { describe, expect, it } from "vitest";
import type { RunEvent } from "@hades/runtime";
import type { Taint } from "@hades/schemas";
import { TraceBus } from "../src/bus";
import { createRunTraceSink, type SeatRef } from "../src/runsink";
import type { TraceEvent } from "../src/events";
import { T0, T1 } from "./fixtures";

const CLEAN: Taint = { tainted: false, sources: [] };
const DEV: SeatRef = { seatId: "emp_dev", deptId: "dev", tier: "G2" };

function bench(
  seatOf: (id: string) => SeatRef | undefined = (id) => (id === "emp_dev" ? DEV : undefined),
) {
  const bus = new TraceBus(":memory:");
  const sink = createRunTraceSink({
    bus,
    seatOf,
    now: () => new Date("2026-12-03T12:00:00.000Z"),
  });
  return { bus, sink, events: (): TraceEvent[] => bus.readAfter(0) };
}

const start = (over: Partial<Extract<RunEvent, { type: "run-start" }>> = {}): RunEvent => ({
  type: "run-start",
  runId: "run_1",
  seq: 0,
  at: T0,
  employeeId: "emp_dev",
  ticketId: "ticket_1",
  taskType: "software-development.lint-fix",
  tools: ["read_file"],
  taint: CLEAN,
  ...over,
});

const end = (over: Partial<Extract<RunEvent, { type: "run-end" }>> = {}): RunEvent => ({
  type: "run-end",
  runId: "run_1",
  seq: 9,
  at: T1,
  outcome: "success",
  reason: "end_turn",
  turns: 1,
  toolCalls: 1,
  usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 },
  costUsdMicros: 1_500_000,
  taint: CLEAN,
  finalText: "fixed the lint",
  ...over,
});

describe("createRunTraceSink", () => {
  it("projects a run into turn.start, turn.step, tool.use and run.completed", () => {
    const b = bench();
    b.sink.emit(start());
    b.sink.emit({
      type: "model-call",
      runId: "run_1",
      seq: 1,
      at: T0,
      turn: 1,
      provider: "anthropic",
      model: "claude-sonnet-4",
      tier: "own",
      ok: true,
    });
    b.sink.emit({
      type: "tool-call",
      runId: "run_1",
      seq: 2,
      at: T0,
      turn: 1,
      callId: "call_1",
      tool: "read_file",
      args: { path: "src/parser.ts", limit: 40 },
      executor: "local",
    });
    b.sink.emit(end());

    const events = b.events();
    expect(events.map((e) => e.t)).toEqual([
      "turn.start",
      "turn.step",
      "tool.use",
      "run.completed",
    ]);
    expect(events[0]).toMatchObject({
      seatId: "emp_dev",
      ticketId: "ticket_1",
      activity: "software-development.lint-fix",
    });
    expect(events[1]).toMatchObject({ seatId: "emp_dev", icon: "model" });
    expect(events[2]).toMatchObject({ tool: "read_file", target: "src/parser.ts" });
    expect(events[3]).toMatchObject({
      run: {
        id: "run_1",
        seatId: "emp_dev",
        deptId: "dev",
        ticketId: "ticket_1",
        tier: "G2",
        model: "claude-sonnet-4",
        teacher: false,
        usd: 1.5,
        tokensIn: 120,
        tokensOut: 30,
        ms: 3_600_000,
        outcome: "ok",
        summary: "fixed the lint",
        tool: "read_file",
      },
    });
    // Timestamps come from the bus, so they are already ordered.
    expect(events.map((e) => e.ts)).toEqual([...events.map((e) => e.ts)].sort((x, y) => x - y));

    // A second run reuses the sink but not the state of the first.
    b.sink.emit(start({ runId: "run_2", seq: 0 }));
    b.sink.emit(end({ runId: "run_2", seq: 1, costUsdMicros: 20_000 }));
    expect(
      b
        .events()
        .map((e) => e.t)
        .slice(4),
    ).toEqual(["turn.start", "run.completed"]);
    b.bus.close();
  });

  it("adds one honest strain delta when a run fails", () => {
    const b = bench();
    b.sink.emit(start());
    b.sink.emit(end({ outcome: "failure", reason: "provider-error", finalText: "" }));
    const events = b.events();
    expect(events.map((e) => e.t)).toEqual(["turn.start", "run.completed", "seat.affect"]);
    expect(events[1]).toMatchObject({ run: { outcome: "fail", summary: "provider-error" } });
    expect(events[2]).toMatchObject({
      seatId: "emp_dev",
      kind: "spike",
      reason: "a run failed",
      delta: { stress: 0.08 },
    });
    b.bus.close();
  });

  it("emits nothing for a run with no ticket, rather than inventing one", () => {
    const b = bench();
    b.sink.emit(start({ ticketId: undefined }));
    b.sink.emit({
      type: "model-call",
      runId: "run_1",
      seq: 1,
      at: T0,
      turn: 1,
      provider: "anthropic",
      model: "claude-sonnet-4",
      ok: true,
    });
    b.sink.emit({
      type: "tool-call",
      runId: "run_1",
      seq: 2,
      at: T0,
      turn: 1,
      callId: "call_1",
      tool: "read_file",
      args: {},
      executor: "local",
    });
    b.sink.emit(end());
    expect(b.events()).toEqual([]);
    b.bus.close();
  });

  it("emits nothing for a seat that is not on the floor", () => {
    const b = bench(() => undefined);
    b.sink.emit(start());
    b.sink.emit(end());
    expect(b.events()).toEqual([]);
    b.bus.close();
  });

  it("never throws into the run it is watching", () => {
    const b = bench(() => {
      throw new Error("the store went away");
    });
    expect(() => b.sink.emit(start())).not.toThrow();
    expect(() => b.sink.emit(end())).not.toThrow();
    expect(b.events()).toEqual([]);
    b.bus.close();
  });
});
