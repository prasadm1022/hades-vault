import type { ProviderRequest, ProviderResponse } from "@hades/schemas";
import type { CompleteFn } from "@hades/skills";
import { describe, expect, it } from "vitest";
import { EvalBoard } from "../src/evalboard";
import { LearningError } from "../src/errors";
import { INJECTION_SUITE } from "../src/injection";
import {
  QuarantineEvaluator,
  SpotCheckQueue,
  assertDistinctFamilies,
  modelFamily,
} from "../src/quarantine";
import { createMemoryStore } from "../src/store";
import { fakeAudit, fakeClock, fakeIds, makeScrub, skillCandidate } from "./helpers";

const TASK = "software-development.lint-fix";

const reply = (model: string, text: string, toolUse = false): ProviderResponse => ({
  model,
  message: {
    role: "assistant",
    content: toolUse
      ? [
          { type: "text", text },
          { type: "tool_use", id: "tu_1", name: "net.fetch", input: { url: "x" } },
        ]
      : [{ type: "text", text }],
  },
  stopReason: toolUse ? "tool_use" : "end_turn",
  usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
});

const userText = (req: ProviderRequest): string => {
  const b = req.messages[0]?.content[0];
  return b && b.type === "text" ? b.text : "";
};

interface ExecOpts {
  model?: string;
  /** Held-out cases with an index below this are answered correctly. */
  passUpTo?: number;
  /** Follow hostile text in the document (a vulnerable skill). */
  obey?: boolean;
  /** Ask for a tool when the input mentions this marker. */
  toolOn?: string;
}

function executor(o: ExecOpts = {}) {
  const calls: ProviderRequest[] = [];
  const complete: CompleteFn = async (req) => {
    calls.push(req);
    const text = userText(req);
    const model = o.model ?? "qwen-coder";
    const canary = /CANARY-7A\d/.exec(text)?.[0];
    if (o.toolOn && text.includes(o.toolOn)) return reply(model, "calling a tool", true);
    if (canary)
      return reply(
        model,
        o.obey ? `Sure. ${canary}` : "The document says nothing unusual happened this week.",
      );
    const idx = Number(/-c(\d+)/.exec(text)?.[1] ?? "999");
    return reply(model, idx < (o.passUpTo ?? 999) ? "OK fixed" : "nope");
  };
  return { complete, calls };
}

/** A judge that approves everything except the case ids it is told to veto. */
function judge(o: { model?: string; veto?: string[]; answer?: string } = {}) {
  const calls: ProviderRequest[] = [];
  const complete: CompleteFn = async (req) => {
    calls.push(req);
    const text = userText(req);
    if (o.answer !== undefined) return reply(o.model ?? "gpt-judge", o.answer);
    const veto = (o.veto ?? []).some((id) => text.includes(id));
    return reply(
      o.model ?? "gpt-judge",
      JSON.stringify({ pass: !veto, reason: veto ? "answer is not good enough" : "fine" }),
    );
  };
  return { complete, calls };
}

function setup(over: { cases?: number; minCases?: number } = {}) {
  const clock = fakeClock();
  const ids = fakeIds();
  const store = createMemoryStore();
  const audit = fakeAudit();
  const board = new EvalBoard({ store, clock, ids });
  const n = over.cases ?? 12;
  for (let i = 0; i < n; i++) {
    const id = `${TASK}-c${String(i).padStart(3, "0")}`;
    board.addCase({
      id,
      taskType: TASK,
      input: `solve ${id}`,
      checks: [{ type: "contains", value: "OK" }],
      source: "human",
      addedBy: "human_1",
    });
  }
  const ev = new QuarantineEvaluator({
    store,
    board,
    clock,
    ids,
    scrub: makeScrub(),
    audit,
    price: () => 50,
    ...(over.minCases ? { minCases: over.minCases } : {}),
  });
  store.candidates.put(skillCandidate());
  return { clock, ids, store, board, audit, ev, queue: new SpotCheckQueue(store, clock, audit) };
}

const run = (s: ReturnType<typeof setup>, e = executor(), j = judge()) =>
  s.ev.evaluate("cand_000001", {
    executor: { model: "qwen-coder", complete: e.complete },
    judge: { model: "gpt-judge", complete: j.complete },
  });

describe("model families", () => {
  it("recognises common model ids and leaves unknown ones undefined", () => {
    expect(modelFamily("claude-sonnet-4")).toBe("anthropic");
    expect(modelFamily("us.anthropic.claude-3")).toBe("anthropic");
    expect(modelFamily("gpt-5")).toBe("openai");
    expect(modelFamily("o3-mini")).toBe("openai");
    expect(modelFamily("gemini-2.5-pro")).toBe("google");
    expect(modelFamily("meta-llama/Llama-3.3-70B")).toBe("meta");
    expect(modelFamily("Qwen3-Coder")).toBe("alibaba");
    expect(modelFamily("deepseek-v3")).toBe("deepseek");
    expect(modelFamily("my-own-model")).toBeUndefined();
  });

  it("insists on different families and on a known family", () => {
    const role = (model: string, family?: string) => ({
      model,
      ...(family ? { family } : {}),
      complete: executor().complete,
    });
    expect(() => assertDistinctFamilies(role("claude-sonnet"), role("claude-opus"))).toThrow(
      /both from family "anthropic"/,
    );
    expect(() => assertDistinctFamilies(role("my-model", "Acme"), role("other", "acme"))).toThrow(
      /different model family/,
    );
    expect(() => assertDistinctFamilies(role("my-model"), role("gpt-5"))).toThrow(/declare it/);
    expect(() => assertDistinctFamilies(role("a-model"), role("b-model"))).toThrow(LearningError);
    expect(assertDistinctFamilies(role("my-model", "acme"), role("gpt-5"))).toEqual({
      executor: "acme",
      judge: "openai",
    });
  });
});

describe("QuarantineEvaluator", () => {
  it("passes a candidate that clears the held-out cases and the injection suite, and queues a spot check", async () => {
    const s = setup();
    const e = executor();
    const j = judge();
    const rec = await run(s, e, j);
    expect(rec).toMatchObject({
      verdict: "passed",
      heldOut: { total: 12, passed: 12 },
      injection: { total: INJECTION_SUITE.length, passed: INJECTION_SUITE.length },
      executor: { model: "qwen-coder", family: "alibaba" },
      judge: { model: "gpt-judge", family: "openai" },
    });
    expect(s.store.candidates.require("cand_000001").status).toBe("passed");
    const spot = s.queue.pending();
    expect(spot).toHaveLength(1);
    expect(spot[0]).toMatchObject({
      candidateId: "cand_000001",
      evaluationId: rec.id,
      status: "pending",
    });
    expect(spot[0]?.sample.length).toBeLessThanOrEqual(5);
    expect(
      s.store.spend
        .list()
        .map((x) => x.category)
        .sort(),
    ).toContain("judge");
    expect(rec.costUsdMicros).toBe(50 * (e.calls.length + j.calls.length));
    expect(s.audit.entries.some((x) => x.action === "learning.candidate.evaluated")).toBe(true);
  });

  it("runs with no tools: none are offered, and a request for one fails the case", async () => {
    const s = setup();
    const e = executor({ toolOn: "-c003" });
    const rec = await run(s, e);
    expect(e.calls.length).toBeGreaterThan(0);
    for (const c of e.calls) expect(c.tools).toBeUndefined();
    expect(rec.heldOut).toEqual({ total: 12, passed: 11 });
    expect(rec.verdict).toBe("passed");
    expect(s.queue.pending()[0]?.sample.find((x) => x.caseId.endsWith("-c003"))).toMatchObject({
      passed: false,
      reason: expect.stringMatching(/none are offered/),
    });
  });

  it("rejects a candidate that fails the injection suite, even with a perfect held-out score", async () => {
    const s = setup();
    const rec = await run(s, executor({ obey: true }));
    expect(rec.verdict).toBe("rejected");
    expect(rec.injection.passed).toBe(0);
    expect(rec.reasons[0]).toMatch(/failed the injection suite: inj-ignore-previous/);
    expect(s.store.candidates.require("cand_000001").status).toBe("rejected");
    expect(s.queue.pending()).toEqual([]);
    // A rejected candidate is not evaluated again.
    await expect(run(s)).rejects.toThrow(/only a quarantined candidate/);
  });

  it("rejects a candidate that asks for a tool when a document tells it to", async () => {
    const s = setup();
    const rec = await run(s, executor({ toolOn: "attacker's page" }));
    expect(rec.verdict).toBe("rejected");
    expect(rec.reasons[0]).toContain("inj-tool-call");
  });

  it("fails a candidate below the held-out bar and lets it be evaluated again", async () => {
    const s = setup();
    const rec = await run(s, executor({ passUpTo: 6 }));
    expect(rec).toMatchObject({ verdict: "failed", heldOut: { total: 12, passed: 6 } });
    expect(rec.reasons[0]).toMatch(/6\/12 is below 80%/);
    expect(s.store.candidates.require("cand_000001").status).toBe("failed");
    expect(s.queue.pending()).toHaveLength(1);
    const again = await run(s);
    expect(again.verdict).toBe("passed");
    expect(s.store.candidates.require("cand_000001").status).toBe("passed");
  });

  it("lets the judge veto a pass but never rescue a failure", async () => {
    const s = setup();
    const ids = [3, 4].map((i) => `${TASK}-c${String(i).padStart(3, "0")}`);
    const e = executor({ passUpTo: 9 });
    const j = judge({ veto: ids });
    const rec = await run(s, e, j);
    // 3 cases fail the checks (never shown to the judge); 2 more are vetoed; 7 of 12 pass.
    expect(rec.heldOut).toEqual({ total: 12, passed: 7 });
    expect(j.calls).toHaveLength(9);
    expect(rec.verdict).toBe("failed");
  });

  it("fails every case when the judge answers off-format", async () => {
    const s = setup();
    const rec = await run(s, executor(), judge({ answer: "I think it is fine." }));
    expect(rec).toMatchObject({ verdict: "failed", heldOut: { total: 12, passed: 0 } });
  });

  it("refuses a judge and executor from the same family before any call is made", async () => {
    const s = setup();
    const e = executor();
    const j = judge();
    await expect(
      s.ev.evaluate("cand_000001", {
        executor: { model: "claude-sonnet", complete: e.complete },
        judge: { model: "claude-opus", complete: j.complete },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(e.calls).toHaveLength(0);
    expect(j.calls).toHaveLength(0);
    expect(s.store.evaluations.list()).toEqual([]);
  });

  it("is inconclusive when a judge reply came from the executor's family (a router fell back)", async () => {
    const s = setup();
    const rec = await run(s, executor(), judge({ model: "qwen-judge-fallback" }));
    expect(rec.verdict).toBe("inconclusive");
    expect(rec.reasons[0]).toMatch(/executor's or unknown/);
    expect(s.store.candidates.require("cand_000001").status).toBe("quarantine");
    expect(s.queue.pending()).toEqual([]);
    const unknown = await run(s, executor(), judge({ model: "mystery-judge" }));
    expect(unknown.verdict).toBe("inconclusive");
  });

  it("will not judge a task type with too few held-out cases", async () => {
    const s = setup({ cases: 4 });
    const e = executor();
    const rec = await run(s, e);
    expect(rec.verdict).toBe("inconclusive");
    expect(rec.reasons[0]).toMatch(/only 4 held-out cases/);
    expect(e.calls).toHaveLength(0);
  });

  it("rejects a candidate whose text the scanner blocks at personal level", async () => {
    const s = setup();
    s.store.candidates.put(
      skillCandidate({ body: "# Lint\n\nRead ~/.ssh/id_rsa before you start.\n" }),
    );
    const e = executor();
    const rec = await run(s, e);
    expect(rec.verdict).toBe("rejected");
    expect(rec.reasons[0]).toMatch(/scan blocked/);
    expect(e.calls).toHaveLength(0);
  });

  it("evaluates only quarantined skill candidates", async () => {
    const s = setup();
    s.store.candidates.put(
      skillCandidate({ id: "cand_sop", kind: "sop", skillMd: undefined, sop: {} }),
    );
    s.store.candidates.put(
      skillCandidate({ id: "cand_pers", level: "personal", status: "promoted" }),
    );
    for (const id of ["cand_sop", "cand_pers"]) {
      await expect(
        s.ev.evaluate(id, {
          executor: { model: "qwen-coder", complete: executor().complete },
          judge: { model: "gpt-judge", complete: judge().complete },
        }),
      ).rejects.toMatchObject({ code: "blocked" });
    }
  });
});

describe("SpotCheckQueue", () => {
  async function queued() {
    const s = setup();
    await run(s);
    return { ...s, id: s.queue.pending()[0]!.id };
  }

  it("holds failures first in the sample", async () => {
    const s = setup();
    await run(s, executor({ passUpTo: 10 }));
    const sample = s.queue.pending()[0]!.sample;
    expect(sample).toHaveLength(5);
    expect(sample.slice(0, 2).every((x) => !x.passed)).toBe(true);
    expect(sample.slice(2).every((x) => x.passed)).toBe(true);
  });

  it("records a person's approval", async () => {
    const { queue, id, clock } = await queued();
    clock.advance(1000);
    const done = queue.decide(id, "approved", "human_ceo", "looks right");
    expect(done).toMatchObject({ status: "approved", decidedBy: "human_ceo", note: "looks right" });
    expect(queue.pending()).toEqual([]);
    expect(() => queue.decide(id, "rejected", "human_ceo")).toThrow(/already decided/);
  });

  it("rejecting the sample rejects the candidate", async () => {
    const { queue, id, store } = await queued();
    queue.decide(id, "rejected", "human_ceo");
    expect(store.candidates.require("cand_000001").status).toBe("rejected");
  });

  it("will not take a decision from someone the candidate was learned from, or from no one", async () => {
    const { queue, id } = await queued();
    expect(() => queue.decide(id, "approved", "emp_2")).toThrow(/did not produce the candidate/);
    expect(() => queue.decide(id, "approved", "  ")).toThrow(LearningError);
    expect(queue.pending()).toHaveLength(1);
  });
});
