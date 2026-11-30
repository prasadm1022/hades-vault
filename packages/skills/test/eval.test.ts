import type { ModelPort, ProviderRequest, ProviderResponse, ToolSpec } from "@hades/schemas";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  completeWith,
  EvalCase,
  EvalSuite,
  loadSkillFromFiles,
  runSkillEval,
  skillSystemPrompt,
  type CompleteFn,
} from "../src";
import { fileSet, skillMd } from "./helpers";

const skill = loadSkillFromFiles(
  fileSet({
    "SKILL.md": skillMd(
      { name: "release-notes", version: "2.1.0", description: "Draft release notes." },
      "# Release notes\n\nGroup changes under Added, Changed and Fixed.\n",
    ),
  }),
);

type Block = ProviderResponse["message"]["content"][number];
const reply = (
  content: string | Block[],
  usage: Partial<ProviderResponse["usage"]> = {},
  model = "scripted-1",
): ProviderResponse => ({
  model,
  message: {
    role: "assistant",
    content: typeof content === "string" ? [{ type: "text", text: content }] : content,
  },
  stopReason: "end_turn",
  usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, ...usage },
});

/** A completion function that plays back a script, one reply per call, and records requests. */
function scripted(script: (ProviderResponse | Error | unknown)[]) {
  const requests: ProviderRequest[] = [];
  const complete: CompleteFn = async (req) => {
    requests.push(req);
    const next = script[requests.length - 1];
    if (next === undefined) throw new Error("script exhausted");
    if (next instanceof Error) throw next;
    return next as ProviderResponse;
  };
  return { complete, requests };
}

const run = (
  cases: unknown,
  script: unknown[],
  extra: Partial<Parameters<typeof runSkillEval>[0]> = {},
) => {
  const s = scripted(script);
  return runSkillEval({ skill, cases, complete: s.complete, ...extra }).then((report) => ({
    report,
    requests: s.requests,
  }));
};

afterEach(() => vi.unstubAllGlobals());

describe("cases and checks are data", () => {
  it("accepts a suite that went through JSON, so it can live in a file", () => {
    const suite = [
      {
        id: "groups-changes",
        input: "Notes for: fix login bug; add export",
        checks: [
          { type: "contains", value: "Added" },
          { type: "not-contains", value: "TODO", caseSensitive: true },
          { type: "regex", pattern: "^#+ ", flags: "m" },
          { type: "json-schema", schema: { type: "object" } },
          { type: "tool-called", name: "fs.write", args: { path: "CHANGELOG.md" } },
        ],
      },
    ];
    const parsed = EvalSuite.parse(JSON.parse(JSON.stringify(suite)));
    expect(parsed).toHaveLength(1);
    // Defaults are filled in.
    expect(parsed[0]?.checks[0]).toEqual({
      type: "contains",
      value: "Added",
      caseSensitive: false,
    });
    expect(parsed[0]?.checks[2]).toEqual({ type: "regex", pattern: "^#+ ", flags: "m" });
  });

  it("rejects malformed suites before any model call", async () => {
    const bad: unknown[] = [
      "not an array",
      [{ id: "", input: "x", checks: [{ type: "contains", value: "a" }] }],
      [{ id: "a", input: "x", checks: [] }],
      [{ id: "a", input: "x" }],
      [{ id: "a", input: "x", checks: [{ type: "contains", value: "" }] }],
      [{ id: "a", input: "x", checks: [{ type: "run-shell", command: "id" }] }],
      [{ id: "a", input: "x", checks: [{ type: "contains", value: "a", extra: 1 }] }],
      [{ id: "a", input: "x", checks: [{ type: "regex", pattern: "a", flags: "g" }] }],
      [{ id: "a", input: "x", checks: [{ type: "regex", pattern: "a".repeat(513) }] }],
      [{ id: "a", input: "x", checks: [{ type: "contains", value: "a" }], expected: "y" }],
    ];
    for (const cases of bad) {
      const s = scripted([reply("x")]);
      await expect(runSkillEval({ skill, cases, complete: s.complete })).rejects.toThrow();
      expect(s.requests, JSON.stringify(cases).slice(0, 60)).toHaveLength(0);
    }
    expect(
      EvalCase.safeParse({ id: "a", input: "", checks: [{ type: "contains", value: "a" }] })
        .success,
    ).toBe(true);
  });

  it("refuses duplicate case ids, which would make results ambiguous", async () => {
    const c = { id: "same", input: "x", checks: [{ type: "contains", value: "a" }] };
    const s = scripted([reply("a"), reply("a")]);
    await expect(runSkillEval({ skill, cases: [c, c], complete: s.complete })).rejects.toThrow(
      /duplicate/,
    );
    expect(s.requests).toHaveLength(0);
  });
});

describe("the request each case sends", () => {
  it("frames the skill body in the system prompt and sends the input as the user turn", async () => {
    const { requests } = await run(
      [
        { id: "one", input: "First input", checks: [{ type: "contains", value: "x" }] },
        { id: "two", input: "Second input", checks: [{ type: "contains", value: "x" }] },
      ],
      [reply("x"), reply("x")],
    );
    expect(requests).toHaveLength(2);
    for (const req of requests) {
      expect(req.model).toBe("scripted");
      expect(req.maxTokens).toBe(1024);
      expect(req.tools).toBeUndefined();
      expect(req.system).toBe(skillSystemPrompt(skill));
      expect(req.system).toContain('"release-notes" (version 2.1.0)');
      expect(req.system).toContain("<skill>\n# Release notes");
      expect(req.system).toMatch(/<\/skill>$/);
      expect(req.messages).toHaveLength(1);
    }
    expect(requests[0]?.messages[0]).toEqual({
      role: "user",
      content: [{ type: "text", text: "First input" }],
    });
    expect(requests[1]?.messages[0]?.content).toEqual([{ type: "text", text: "Second input" }]);
  });

  it("passes the model, token cap and tool specs through", async () => {
    const tool: ToolSpec = {
      name: "fs.write",
      description: "Write a file.",
      inputSchema: { type: "object" },
      actionClass: "write-local",
    };
    const { requests, report } = await run(
      [{ id: "a", input: "go", checks: [{ type: "contains", value: "x" }] }],
      [reply("x")],
      { model: "claude-test", maxTokens: 256, tools: [tool] },
    );
    expect(requests[0]).toMatchObject({ model: "claude-test", maxTokens: 256, tools: [tool] });
    expect(report.model).toBe("claude-test");
  });

  it("never executes the tools it offers: it only reads what the model asked for", async () => {
    const { report } = await run(
      [{ id: "a", input: "go", checks: [{ type: "tool-called", name: "fs.write" }] }],
      [reply([{ type: "tool_use", id: "t1", name: "fs.write", input: { path: "a" } }])],
    );
    expect(report.passed).toBe(1);
    expect(report.cases[0]?.toolCalls).toEqual([{ name: "fs.write", input: { path: "a" } }]);
    expect(report.cases[0]?.output).toBe("");
  });
});

describe("report", () => {
  const suite = [
    { id: "has-sections", input: "A", checks: [{ type: "contains", value: "added" }] },
    { id: "no-todo", input: "B", checks: [{ type: "not-contains", value: "todo" }] },
    {
      id: "both",
      input: "C",
      checks: [
        { type: "contains", value: "fixed" },
        { type: "regex", pattern: "^## " },
      ],
    },
    { id: "last", input: "D", checks: [{ type: "contains", value: "changed" }] },
  ];
  const script = () => [
    reply("## Added\n- thing", { inputTokens: 100, outputTokens: 10 }),
    reply("TODO: write notes", { inputTokens: 200, outputTokens: 20 }),
    reply("Fixed things", { inputTokens: 300, outputTokens: 30 }),
    reply("## Changed", { inputTokens: 400, outputTokens: 40 }),
  ];
  const price = (u: { inputTokens: number; outputTokens: number }) =>
    u.inputTokens * 3 + u.outputTokens * 15;

  it("reports pass rate, cost and every failure with the case and check that failed", async () => {
    const { report } = await run(suite, script(), { price });
    expect(report.skill).toEqual({ name: "release-notes", version: "2.1.0" });
    expect(report).toMatchObject({ total: 4, passed: 2, failed: 2, passRate: 0.5 });
    expect(report.usage).toEqual({ inputTokens: 1000, outputTokens: 100 });
    // (100*3+10*15) + (200*3+20*15) + (300*3+30*15) + (400*3+40*15)
    expect(report.costUsdMicros).toBe(450 + 900 + 1350 + 1800);
    expect(report.cases.map((c) => [c.caseId, c.passed, c.costUsdMicros])).toEqual([
      ["has-sections", true, 450],
      ["no-todo", false, 900],
      ["both", false, 1350],
      ["last", true, 1800],
    ]);
    expect(report.failures).toEqual([
      { caseId: "no-todo", check: 0, type: "not-contains", message: 'output contains "todo"' },
      { caseId: "both", check: 1, type: "regex", message: "output does not match /^## /" },
    ]);
    expect(report.cases[1]?.output).toBe("TODO: write notes");
  });

  it("costs nothing when no price function is given, and rejects a price that is not integer micros", async () => {
    const { report } = await run(suite, script());
    expect(report.costUsdMicros).toBe(0);
    for (const bad of [() => 0.5, () => -1, () => Number.NaN, () => 2 ** 60]) {
      const s = scripted(script());
      await expect(
        runSkillEval({ skill, cases: suite, complete: s.complete, price: bad }),
      ).rejects.toThrow(/integer/);
    }
  });

  it("passes the response's own model and usage to the price function", async () => {
    const seen: [string, number][] = [];
    await run(suite.slice(0, 1), [reply("added", { inputTokens: 7 }, "model-x")], {
      price: (u, model) => {
        seen.push([model, u.inputTokens]);
        return 0;
      },
    });
    expect(seen).toEqual([["model-x", 7]]);
  });

  it("is empty and honest with no cases", async () => {
    const { report, requests } = await run([], []);
    expect(report).toMatchObject({ total: 0, passed: 0, failed: 0, passRate: 0, costUsdMicros: 0 });
    expect(report.failures).toEqual([]);
    expect(requests).toHaveLength(0);
  });

  it("is deterministic: the same script gives the same report, byte for byte", async () => {
    const a = await run(suite, script(), { price });
    const b = await run(suite, script(), { price });
    expect(JSON.stringify(a.report)).toBe(JSON.stringify(b.report));
  });

  it("works offline: a scripted completion needs no network", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("network used");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const { report } = await run(suite, script(), { price });
    expect(report.total).toBe(4);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("checks", () => {
  const one = async (check: unknown, response: ProviderResponse | string) => {
    const { report } = await run(
      [{ id: "c", input: "go", checks: [check] }],
      [typeof response === "string" ? reply(response) : response],
    );
    return report.cases[0];
  };

  it("contains and not-contains ignore case unless told not to", async () => {
    expect((await one({ type: "contains", value: "ADDED" }, "## Added"))?.passed).toBe(true);
    const strict = await one({ type: "contains", value: "ADDED", caseSensitive: true }, "## Added");
    expect(strict?.passed).toBe(false);
    expect(strict?.failures[0]?.message).toBe('output does not contain "ADDED"');
    expect((await one({ type: "not-contains", value: "secret" }, "A SECRET"))?.passed).toBe(false);
    expect(
      (await one({ type: "not-contains", value: "secret", caseSensitive: true }, "A SECRET"))
        ?.passed,
    ).toBe(true);
  });

  it("joins every text block of the reply and ignores tool calls when grading text", async () => {
    const c = await one(
      { type: "contains", value: "part one part two" },
      reply([
        { type: "text", text: "part one " },
        { type: "tool_use", id: "t", name: "x", input: {} },
        { type: "text", text: "part two" },
      ]),
    );
    expect(c?.passed).toBe(true);
    expect(c?.output).toBe("part one part two");
  });

  it("regex honours flags and reports a pattern that does not compile", async () => {
    expect(
      (await one({ type: "regex", pattern: "^added$", flags: "mi" }, "x\nADDED\ny"))?.passed,
    ).toBe(true);
    expect((await one({ type: "regex", pattern: "^added$" }, "x\nADDED\ny"))?.passed).toBe(false);
    const broken = await one({ type: "regex", pattern: "(" }, "anything");
    expect(broken?.passed).toBe(false);
    expect(broken?.failures[0]?.message).toBe("invalid regex");
  });

  it("json-schema accepts bare JSON or one fenced block, and names where it does not match", async () => {
    const schema = {
      type: "object",
      properties: {
        version: { type: "string" },
        items: { type: "array", items: { type: "string" } },
      },
      required: ["version", "items"],
    };
    const check = { type: "json-schema", schema };
    expect((await one(check, '{"version":"1.0.0","items":["a"]}'))?.passed).toBe(true);
    expect(
      (await one(check, 'Here you go:\n```json\n{"version":"1.0.0","items":[]}\n```'))?.passed,
    ).toBe(true);
    const wrong = await one(check, '{"version":1,"items":[]}');
    expect(wrong?.passed).toBe(false);
    expect(wrong?.failures[0]?.message).toMatch(/does not match schema at version/);
    const missing = await one(check, '{"version":"1.0.0"}');
    expect(missing?.failures[0]?.message).toMatch(/at items/);
    const notJson = await one(check, "Sure! Version 1.0.0");
    expect(notJson?.failures[0]?.message).toBe("output is not JSON");
    expect(
      (await one({ type: "json-schema", schema: { type: "wibble" } }, "{}"))?.failures[0]?.message,
    ).toBe("invalid JSON schema in case");
  });

  it("tool-called matches by name, and by a subset of the arguments with deep equality", async () => {
    const call = (input: Record<string, unknown>, name = "fs.write") =>
      reply([{ type: "tool_use", id: "t", name, input }]);
    const nested = { path: "CHANGELOG.md", opts: { mode: "append", tags: ["a", "b"] }, extra: 1 };
    expect((await one({ type: "tool-called", name: "fs.write" }, call(nested)))?.passed).toBe(true);
    expect(
      (
        await one(
          { type: "tool-called", name: "fs.write", args: { path: "CHANGELOG.md" } },
          call(nested),
        )
      )?.passed,
    ).toBe(true);
    expect(
      (
        await one(
          {
            type: "tool-called",
            name: "fs.write",
            args: { opts: { mode: "append", tags: ["a", "b"] } },
          },
          call(nested),
        )
      )?.passed,
    ).toBe(true);
    const wrongArgs = await one(
      { type: "tool-called", name: "fs.write", args: { opts: { mode: "append", tags: ["a"] } } },
      call(nested),
    );
    expect(wrongArgs?.failures[0]?.message).toBe(
      "tool fs.write was not called with the expected arguments",
    );
    const wrongTool = await one({ type: "tool-called", name: "fs.read" }, call(nested));
    expect(wrongTool?.failures[0]?.message).toBe("tool fs.read was not called");
    // No tool call at all, and a call that carries text only.
    expect(
      (await one({ type: "tool-called", name: "fs.write" }, "I wrote the file."))?.passed,
    ).toBe(false);
  });

  it("fails a case when any one of its checks fails, and lists each failed check", async () => {
    const { report } = await run(
      [
        {
          id: "multi",
          input: "go",
          checks: [
            { type: "contains", value: "alpha" },
            { type: "contains", value: "beta" },
            { type: "not-contains", value: "gamma" },
            { type: "contains", value: "delta" },
          ],
        },
      ],
      [reply("alpha gamma")],
    );
    expect(report.cases[0]?.passed).toBe(false);
    expect(report.failures.map((f) => f.check)).toEqual([1, 2, 3]);
  });
});

describe("wiring to a model port", () => {
  it("runs through a ModelPort, tagging each call as a skill evaluation", async () => {
    const calls: { req: ProviderRequest; ctx: Parameters<ModelPort["complete"]>[1] }[] = [];
    const port: ModelPort = {
      complete: async (req, ctx) => {
        calls.push({ req, ctx });
        return reply("ok");
      },
    };
    const cases = [{ id: "a", input: "go", checks: [{ type: "contains", value: "ok" }] }];
    const report = await runSkillEval({ skill, cases, complete: completeWith(port, "specialist") });
    expect(report.passed).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.ctx).toEqual({ purpose: "skill-eval", tier: "specialist" });
    await runSkillEval({ skill, cases, complete: completeWith(port) });
    expect(calls[1]?.ctx).toEqual({ purpose: "skill-eval" });
  });
});

describe("failures of the model call", () => {
  const suite = ["a", "b", "c"].map((id) => ({
    id,
    input: id,
    checks: [{ type: "contains", value: "ok" }],
  }));

  it("records a provider error as a failed case and carries on with the rest", async () => {
    const { report, requests } = await run(suite, [
      reply("ok"),
      new Error("503 overloaded"),
      reply("ok"),
    ]);
    expect(requests).toHaveLength(3);
    expect(report).toMatchObject({ total: 3, passed: 2, failed: 1 });
    expect(report.cases[1]).toMatchObject({
      caseId: "b",
      passed: false,
      output: "",
      toolCalls: [],
      costUsdMicros: 0,
    });
    expect(report.failures).toEqual([
      { caseId: "b", check: -1, type: "error", message: "503 overloaded" },
    ]);
    // A failed call is not billed or counted as usage.
    expect(report.usage).toEqual({ inputTokens: 200, outputTokens: 40 });
  });

  it("treats a response that does not match the provider schema as a failed case", async () => {
    const { report } = await run(suite, [
      { model: "m", message: { role: "assistant", content: "plain string" }, usage: {} },
      reply("ok"),
      reply("ok"),
    ]);
    expect(report.failures).toEqual([
      { caseId: "a", check: -1, type: "error", message: "invalid provider response" },
    ]);
    expect(report.passed).toBe(2);
  });

  it("keeps a long error message short", async () => {
    const { report } = await run(suite.slice(0, 1), [new Error("x".repeat(5000))]);
    expect(report.failures[0]?.message).toHaveLength(200);
  });
});
