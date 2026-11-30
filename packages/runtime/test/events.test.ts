/** HV-039: the run event stream. Typed, complete, ordered, and free of raw secrets. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MemoryEventSink,
  RUN_EVENT_TYPES,
  fanOut,
  scrubDeep,
  type RunEvent,
  type RunEventSink,
  type ScriptTurn,
} from "../src/index";
import {
  FakeApprovals,
  ROOTS,
  USAGE_3500,
  fakeTokens,
  localTool,
  rig,
  runInput,
  tainted,
  vaultTool,
} from "./helpers";

const SECRET = "hv-planted-secret-4c1f9e2b7a";
const exactScrub = (s: string) => s.split(SECRET).join("[REDACTED]");
const turn = (t: ScriptTurn): ScriptTurn => ({ usage: USAGE_3500, ...t });
const use = (name: string, input: Record<string, unknown> = {}, id?: string) => ({
  name,
  input,
  ...(id ? { id } : {}),
});
const types = (events: RunEvent[]) => events.map((e) => e.type);

/** Structural rules every run's stream must satisfy, whatever the outcome. */
function assertWellFormed(events: RunEvent[]): void {
  expect(events.length).toBeGreaterThanOrEqual(2);
  expect(events[0]?.type).toBe("run-start");
  expect(events[events.length - 1]?.type).toBe("run-end");
  expect(events.filter((e) => e.type === "run-start")).toHaveLength(1);
  expect(events.filter((e) => e.type === "run-end")).toHaveLength(1);
  events.forEach((e, i) => {
    expect(e.seq).toBe(i);
    expect(e.runId).toBe("run_1");
    expect(Number.isNaN(Date.parse(e.at))).toBe(false);
  });
  // Each tool-call is answered by exactly one later tool-result with the same call id.
  const calls = events.filter((e) => e.type === "tool-call");
  const results = events.filter((e) => e.type === "tool-result");
  expect(results.map((r) => r.callId).sort()).toEqual(calls.map((c) => c.callId).sort());
  for (const c of calls) {
    const r = events.findIndex((e) => e.type === "tool-result" && e.callId === c.callId);
    expect(r).toBeGreaterThan(events.indexOf(c));
  }
  // Events survive serialisation unchanged: they are plain data.
  expect(JSON.parse(JSON.stringify(events))).toEqual(events);
}

describe("every run emits a start and an end", () => {
  it("on success, with the end event agreeing with the result", async () => {
    const t = localTool("echo", () => ({ content: "hi" }));
    const r = rig([turn({ toolUses: [use("echo")] }), turn({ text: "done" })], [t]);
    const res = await r.runner.run(runInput([t], { ticketId: "tkt_9", tier: "teacher" }));
    assertWellFormed(r.sink.events);
    const start = r.sink.ofType("run-start")[0]!;
    expect(start).toMatchObject({
      employeeId: "emp_1",
      ticketId: "tkt_9",
      taskType: "test",
      tier: "teacher",
      tools: ["echo"],
      taint: { tainted: false, sources: [] },
    });
    expect(r.sink.ofType("run-end")[0]).toMatchObject({
      outcome: "success",
      reason: "end_turn",
      turns: res.turns,
      toolCalls: res.toolCalls,
      usage: res.usage,
      costUsdMicros: res.costUsdMicros,
      taint: res.taint,
      finalText: "done",
    });
  });

  it("on a provider failure", async () => {
    const r = rig([{ error: { kind: "server", status: 500 } }]);
    await r.runner.run(runInput());
    assertWellFormed(r.sink.events);
    expect(r.sink.ofType("run-end")[0]).toMatchObject({
      outcome: "failure",
      reason: "provider-error",
    });
  });

  it("on abort, before the run and during it", async () => {
    const ac = new AbortController();
    ac.abort();
    const early = rig([turn({ text: "x" })]);
    await early.runner.run(runInput([], { signal: ac.signal }));
    assertWellFormed(early.sink.events);
    expect(early.sink.ofType("run-end")[0]?.outcome).toBe("aborted");

    const live = new AbortController();
    let started!: () => void;
    const running = new Promise<void>((res) => (started = res));
    const t = localTool("stuck", () => {
      started();
      return new Promise<never>(() => undefined);
    });
    const r = rig([turn({ toolUses: [use("stuck")] })], [t]);
    const p = r.runner.run(runInput([t], { signal: live.signal }));
    await running;
    live.abort();
    await p;
    assertWellFormed(r.sink.events); // the interrupted call still got its result event
    expect(r.sink.ofType("run-end")[0]?.outcome).toBe("aborted");
  });

  it("when the run stops for approval, carrying the card id", async () => {
    const t = localTool("git", () => ({ content: "x" }), { actionClass: "write-external" });
    const r = rig([turn({ toolUses: [use("git")] })], [t]);
    r.gateway.onAuthorize = () => ({ status: "needs-approval", cardId: "card_5", reason: "r" });
    await r.runner.run(runInput([t]));
    assertWellFormed(r.sink.events);
    expect(r.sink.ofType("run-end")[0]).toMatchObject({
      outcome: "needs-approval",
      pendingCardId: "card_5",
    });
  });

  it("when a budget stops it", async () => {
    const t = localTool("echo", () => ({ content: "x" }));
    const r = rig([turn({ toolUses: [use("echo")] })], [t]);
    await r.runner.run(runInput([t], { budget: { maxTurns: 1 } }));
    assertWellFormed(r.sink.events);
    expect(r.sink.ofType("run-end")[0]).toMatchObject({
      outcome: "budget-exceeded",
      reason: "max-turns",
    });
  });

  it("when configuration is wrong, before any model call", async () => {
    const r = rig([turn({ text: "x" })]);
    await r.runner.run(runInput([], { tools: [localTool("ghost", () => ({ content: "" })).spec] }));
    assertWellFormed(r.sink.events);
    expect(types(r.sink.events)).toEqual(["run-start", "run-end"]);
  });

  it("when something unexpected is thrown", async () => {
    const r = rig([]); // a script with no turns throws a mismatch error inside the provider
    await r.runner.run(runInput());
    assertWellFormed(r.sink.events);
    expect(r.sink.ofType("run-end")[0]).toMatchObject({
      outcome: "failure",
      reason: "internal-error",
    });
  });
});

describe("what the stream contains", () => {
  /**
   * One run that goes through every kind of event: taint, compaction, an approval that is waited
   * on and granted, and a failure loop that the guard stops.
   */
  async function eventfulRun() {
    const approvals = new FakeApprovals();
    approvals.decide("card_1", "approved");
    const big = localTool("big", (a) => ({
      content: `chunk ${String(a.n)}: ${"w".repeat(600)}`,
      taint: tainted("web:example.test"),
    }));
    const git = localTool("git", () => ({ content: "pushed" }), { actionClass: "write-external" });
    const flaky = localTool("flaky", () => ({ content: "no such file", isError: true }));
    const tools = [big, git, flaky];
    const r = rig(
      [
        turn({ toolUses: [use("big", { n: 1 })] }),
        turn({ toolUses: [use("big", { n: 2 })] }),
        turn({ toolUses: [use("big", { n: 3 })] }),
        turn({ toolUses: [use("git", { subcommand: "push" })] }),
        turn({ toolUses: [use("flaky", { p: 1 })] }),
        turn({ toolUses: [use("flaky", { p: 1 })] }),
        turn({ toolUses: [use("flaky", { p: 1 })] }),
      ],
      tools,
      { approvals, compaction: { budgetTokens: 1100, keepRecent: 2 } },
    );
    r.gateway.onAuthorize = (call) =>
      call.tool === "git" && !call.approvalCardId
        ? { status: "needs-approval", cardId: "card_1", reason: "external write" }
        : {
            status: "allow",
            constraints: { roots: ROOTS },
            ...(call.tool === "git" ? { receiptId: "rcpt_1" } : {}),
          };
    const res = await r.runner.run(runInput(tools));
    return { r, res };
  }

  it("covers every documented event type in one eventful run", async () => {
    const { r, res } = await eventfulRun();
    expect(res).toMatchObject({ outcome: "failure", reason: "loop-guard" });
    assertWellFormed(r.sink.events);
    expect(new Set(types(r.sink.events))).toEqual(new Set(RUN_EVENT_TYPES));
  });

  it("lists the event types it can emit", () => {
    expect([...RUN_EVENT_TYPES].sort()).toEqual(
      [
        "approval",
        "compaction",
        "guard",
        "model-call",
        "run-end",
        "run-start",
        "taint",
        "tool-call",
        "tool-result",
        "usage",
      ].sort(),
    );
  });

  it("emits a model-call and a cumulative usage event per model call, with cost", async () => {
    const t = localTool("echo", () => ({ content: "x" }));
    const r = rig([turn({ toolUses: [use("echo")] }), turn({ text: "done" })], [t]);
    await r.runner.run(runInput([t]));
    expect(r.sink.ofType("model-call")).toMatchObject([
      {
        turn: 1,
        provider: "scripted",
        model: "scripted-model",
        tier: "teacher",
        ok: true,
        stopReason: "tool_use",
        costUsdMicros: 3500,
        toolUses: 1,
      },
      { turn: 2, ok: true, stopReason: "end_turn", costUsdMicros: 3500, toolUses: 0 },
    ]);
    expect(r.sink.ofType("usage").map((u) => u.costUsdMicros)).toEqual([3500, 7000]);
    expect(r.sink.ofType("usage")[1]!.usage).toMatchObject({
      inputTokens: 2000,
      outputTokens: 1000,
    });
  });

  it("describes each tool call and its outcome", async () => {
    const t = localTool("echo", (_a, ctx) => {
      // advance the fake clock so the duration is not zero
      void ctx;
      return { content: "hi there" };
    });
    const v = vaultTool("net.fetch");
    const r = rig(
      [
        turn({
          toolUses: [
            use("echo", { text: "x" }, "c1"),
            use("net.fetch", { url: "u" }, "c2"),
            use("ghost", {}, "c3"),
          ],
        }),
        turn({ text: "ok" }),
      ],
      [t, v],
    );
    r.gateway.onInvoke = () => ({ status: "denied", reason: "host not allowed" });
    await r.runner.run(runInput([t, v]));
    expect(r.sink.ofType("tool-call").map((e) => [e.callId, e.tool, e.executor, e.turn])).toEqual([
      ["c1", "echo", "local", 1],
      ["c2", "net.fetch", "vault", 1],
      ["c3", "ghost", "local", 1],
    ]);
    const byId = Object.fromEntries(r.sink.ofType("tool-result").map((e) => [e.callId, e]));
    expect(byId.c1).toMatchObject({ status: "ok", summary: "hi there", tainted: false });
    expect(byId.c2).toMatchObject({ status: "denied", summary: "denied: host not allowed" });
    expect(byId.c3).toMatchObject({ status: "error" });
    expect(r.sink.ofType("tool-call")[0]!.args).toEqual({ text: "x" });
  });

  it("times events with the injected clock, and measures tool duration from it", async () => {
    const t = localTool("slowish", () => ({ content: "x" }));
    const r = rig([turn({ toolUses: [use("slowish")] }), turn({ text: "ok" })], [t]);
    t.execute = async () => {
      r.clock.advance(250);
      return { content: "x" };
    };
    await r.runner.run(runInput([t]));
    expect(r.sink.events[0]?.at).toBe("2026-11-30T12:00:00.000Z");
    expect(r.sink.ofType("tool-result")[0]?.durationMs).toBe(250);
    expect(r.sink.events[r.sink.events.length - 1]?.at).toBe("2026-11-30T12:00:00.250Z");
  });

  it("clips long tool output and arguments in events but not in the model's view", async () => {
    const long = "L".repeat(5000);
    const t = localTool("big", () => ({ content: long }));
    const r = rig([turn({ toolUses: [use("big", { blob: long })] }), turn({ text: "ok" })], [t]);
    await r.runner.run(runInput([t]));
    expect(JSON.stringify(r.sink.ofType("tool-call")[0]!.args).length).toBeLessThan(2200);
    expect(r.sink.ofType("tool-result")[0]!.summary.length).toBeLessThanOrEqual(310);
    const seen = r.provider.requests[1]!.messages.at(-1)!.content[0];
    expect(seen && seen.type === "tool_result" && seen.content.length).toBe(5000);
  });

  it("reports taint with the tool that caused it", async () => {
    const t = localTool("reader", () => ({ content: "x", taint: tainted("web:a.test") }));
    const r = rig([turn({ toolUses: [use("reader", {}, "cc")] }), turn({ text: "ok" })], [t]);
    await r.runner.run(runInput([t]));
    expect(r.sink.ofType("taint")).toEqual([
      expect.objectContaining({
        tool: "reader",
        callId: "cc",
        taint: { tainted: true, sources: ["web:a.test"] },
      }),
    ]);
  });
});

describe("events hold no raw secrets", () => {
  it("scrubs a planted secret wherever it lands: args, results, errors, names, denials, final text", async () => {
    const leak = localTool("leak", () => ({ content: `value ${SECRET}` }));
    const boom = localTool("boom", () => {
      throw new Error(`failed with ${SECRET}`);
    });
    const denied = localTool("denied", () => ({ content: "never" }));
    const r = rig(
      [
        turn({
          toolUses: [
            use("leak", { arg: SECRET }),
            use("boom", { nested: { list: [SECRET] } }),
            use("denied"),
            use(`invented-${SECRET}`),
          ],
        }),
        turn({ text: `final ${SECRET}` }),
      ],
      [leak, boom, denied],
      { scrub: exactScrub },
    );
    r.gateway.onAuthorize = (c) =>
      c.tool === "denied"
        ? { status: "deny", reason: `no, because ${SECRET}` }
        : { status: "allow", constraints: { roots: ROOTS } };
    const res = await r.runner.run(runInput([leak, boom, denied]));
    expect(JSON.stringify(r.sink.events)).not.toContain(SECRET);
    expect(JSON.stringify(res)).not.toContain(SECRET);
    // ... and the model's own view of the results never held it either.
    expect(JSON.stringify(r.provider.requests[1]!.messages.at(-1))).not.toContain(SECRET);
  });

  it("scrubs provider-shaped credentials even with no vault scrubber wired in", async () => {
    const { bearerValue, ...tokens } = fakeTokens();
    // A bare value has no shape to recognise; a bearer header gives it one.
    const everything = [...Object.values(tokens), `Authorization: Bearer ${bearerValue}`].join(" ");
    const t = localTool("leak", () => ({ content: everything }));
    const r = rig(
      [turn({ toolUses: [use("leak", { arg: everything })] }), turn({ text: everything })],
      [t],
    );
    const res = await r.runner.run(runInput([t]));
    // The model's own earlier message (its tool-call arguments) is replayed to the model that wrote
    // it, so it is not a new disclosure; what must be clean is what the tool sent back.
    const dumps = [
      JSON.stringify(r.sink.events),
      JSON.stringify(res),
      JSON.stringify(r.provider.requests[1]!.messages.at(-1)),
    ];
    for (const dump of dumps)
      for (const [kind, value] of Object.entries(tokens))
        expect(dump.includes(value), `${kind} leaked`).toBe(false);
    for (const dump of dumps) expect(dump.includes(bearerValue), "bearer value leaked").toBe(false);
  });

  it("never records the task, the system prompt or the capability token", async () => {
    const r = rig([turn({ text: "ok" })]);
    await r.runner.run(
      runInput([], {
        task: "TASK-TEXT-MARKER",
        system: "SYSTEM-TEXT-MARKER",
        token: "tok_capability_marker",
      }),
    );
    const dump = JSON.stringify(r.sink.events);
    for (const marker of ["TASK-TEXT-MARKER", "SYSTEM-TEXT-MARKER", "tok_capability_marker"])
      expect(dump).not.toContain(marker);
  });
});

describe("sinks", () => {
  it("a sink that throws cannot break a run", async () => {
    const bad: RunEventSink = {
      emit: () => {
        throw new Error("sink exploded");
      },
    };
    const r = rig([turn({ text: "ok" })], [], { sink: bad });
    expect((await r.runner.run(runInput())).outcome).toBe("success");
  });

  it("fanOut gives every sink every event even when one throws", () => {
    const a = new MemoryEventSink();
    const b = new MemoryEventSink();
    const sink = fanOut(
      a,
      {
        emit: () => {
          throw new Error("x");
        },
      },
      b,
    );
    sink.emit({
      type: "usage",
      runId: "r",
      seq: 0,
      at: "t",
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      costUsdMicros: 0,
    });
    expect(a.events).toHaveLength(1);
    expect(b.events).toHaveLength(1);
  });

  it("scrubDeep reaches keys, nested arrays and objects, and stops at a depth limit", () => {
    const up = (s: string) => s.replaceAll("secret", "###");
    expect(
      scrubDeep({ "a-secret": ["x secret", { k: "secret" }], n: 1, ok: true, z: null }, up),
    ).toEqual({
      "a-###": ["x ###", { k: "###" }],
      n: 1,
      ok: true,
      z: null,
    });
    let deep: unknown = "secret";
    for (let i = 0; i < 40; i++) deep = { d: deep };
    expect(JSON.stringify(scrubDeep(deep, up))).toContain("[depth limit]");
    expect(JSON.stringify(scrubDeep(deep, up))).not.toContain("secret");
  });
});

describe("the event types are documented", () => {
  const src = readFileSync(resolve(import.meta.dirname, "../src/events.ts"), "utf8");

  it("every event interface in events.ts has a doc comment", () => {
    const interfaces = [...src.matchAll(/^export interface (\w+Event) /gm)].map((m) => m[1]!);
    expect(interfaces.length).toBe(RUN_EVENT_TYPES.length);
    for (const name of interfaces) {
      const at = src.indexOf(`export interface ${name} `);
      const before = src.slice(Math.max(0, at - 400), at).trimEnd();
      expect(before.endsWith("*/"), `${name} has no doc comment`).toBe(true);
    }
  });

  it("the package README lists every event type", () => {
    const readme = readFileSync(resolve(import.meta.dirname, "../README.md"), "utf8");
    for (const type of RUN_EVENT_TYPES)
      expect(readme, `README is missing ${type}`).toContain(`\`${type}\``);
  });
});
