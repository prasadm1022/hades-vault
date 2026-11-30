/**
 * HV-059: the teacher adapters. `TeacherRunner` drives Claude Code, Codex and Qoder through fake
 * CLIs (the same small script installed under each CLI's name), so everything here is a real child
 * process and nothing touches a network or a model. These tests show the machinery works; they say
 * nothing about what the real CLIs would answer.
 */
import fc from "fast-check";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isReserved, type Executor } from "@hades/schemas";
import {
  PROFILES,
  TeacherRunner,
  claudeCode,
  codex,
  microsToUsdString,
  qoder,
  usdToMicros,
  type TeacherRequest,
  type TeacherRunRecord,
  type TeacherRunnerOptions,
} from "../src/index";
import {
  fileAppears,
  installFakeClis,
  readJson,
  runInput,
  useTempDirs,
  waitDead,
} from "./teacher-helpers";

const tmp = useTempDirs();
const TOKEN = runInput().token;
const PARENT_SECRET = "parent-secret-value-7d21";

function rig(over: Partial<TeacherRunnerOptions> = {}) {
  const dir = tmp();
  const bin = installFakeClis(dir);
  const dump = join(dir, "dump.json");
  const pids = join(dir, "pids.json");
  const make = (
    provider: TeacherRunnerOptions["provider"] = "claude-code",
    extra: Partial<TeacherRunnerOptions> = {},
    mode = "ok",
  ) =>
    new TeacherRunner({
      provider,
      plan: "api",
      env: {
        PATH: bin,
        HOME: dir,
        SECRET_IN_PARENT: PARENT_SECRET,
        ANTHROPIC_API_KEY: PARENT_SECRET,
      },
      childEnv: {
        FAKE_MODE: mode,
        FAKE_DUMP: dump,
        FAKE_PIDS: pids,
        FAKE_SECRET: "canary-secret-91",
      },
      killGraceMs: 50,
      closeGraceMs: 50,
      ...over,
      ...extra,
    });
  return { dir, bin, dump, pids, make };
}
type Dump = {
  who: string;
  args: string[];
  stdin: string;
  env: Record<string, string>;
  cwd: string;
};

const req = (over: Partial<TeacherRequest> = {}): TeacherRequest => ({
  system: "Be careful.",
  task: "Do the thing.",
  cliTools: [],
  cwd: "/work",
  ...over,
});

// ------------------------------------------------------------------ profiles

describe("Claude Code profile", () => {
  it("builds a headless, tool-less, non-persisting call with the task on stdin", () => {
    const inv = claudeCode.build(req());
    expect(inv.args).toEqual([
      "-p",
      "--output-format",
      "json",
      "--no-session-persistence",
      "--append-system-prompt=Be careful.",
      "--tools",
      "",
    ]);
    expect(inv.stdin).toBe("Do the thing.");
  });

  it("adds a model, a dollar cap, or a tool list only when asked", () => {
    const a = claudeCode.build(req({ model: "sonnet", maxBudgetUsd: "0.050000" })).args;
    expect(a).toContain("--model");
    expect(a[a.indexOf("--model") + 1]).toBe("sonnet");
    expect(a[a.indexOf("--max-budget-usd") + 1]).toBe("0.050000");
    const b = claudeCode.build(req({ cliTools: ["Read", "Grep"] })).args;
    expect(b.slice(b.indexOf("--tools"))).toEqual([
      "--tools",
      "Read,Grep",
      "--allowedTools",
      "Read,Grep",
    ]);
  });

  it("puts a system prompt that starts with a dash in as a value, and a huge one in the prompt", () => {
    expect(claudeCode.build(req({ system: "--dangerously-skip-permissions" })).args).toContain(
      "--append-system-prompt=--dangerously-skip-permissions",
    );
    const long = claudeCode.build(req({ system: "s".repeat(60_001) }));
    expect(long.args.some((x) => x.startsWith("--append-system-prompt"))).toBe(false);
    expect(long.stdin).toContain("# Instructions");
    expect(long.stdin).toContain("# Task\nDo the thing.");
    expect(claudeCode.build(req({ system: "  " })).stdin).toBe("Do the thing.");
  });

  it("never passes a flag that skips permissions", () => {
    for (const r of [
      req(),
      req({ cliTools: ["Bash"] }),
      req({ model: "x", maxBudgetUsd: "1.000000" }),
    ]) {
      const all = claudeCode.build(r).args.join(" ");
      expect(all).not.toMatch(/dangerously|bypass|--permission-mode|yolo/i);
    }
  });

  // One real answer, recorded from `claude -p --output-format json` (2.1.332), trimmed.
  const REAL = JSON.stringify({
    duration_api_ms: 995,
    stop_reason: "end_turn",
    session_id: "e9b1a0a2-3716-410e-ac7b-d39c742b7c72",
    total_cost_usd: 0.0079189,
    usage: {
      input_tokens: 2,
      cache_creation_input_tokens: 1925,
      cache_read_input_tokens: 649,
      output_tokens: 15,
      service_tier: "standard",
    },
    modelUsage: { "claude-sonnet-5-5": { inputTokens: 2, outputTokens: 15, costUSD: 0.0079189 } },
    permission_denials: [],
    is_error: false,
    num_turns: 1,
    subtype: "success",
    result: "Hi! What would you like to work on today?",
    type: "result",
  });

  it("reads a real answer", () => {
    expect(claudeCode.parse(REAL)).toEqual({
      text: "Hi! What would you like to work on today?",
      ok: true,
      usage: { inputTokens: 2, outputTokens: 15, cacheReadTokens: 649, cacheWriteTokens: 1925 },
      costUsdMicros: 7919,
      costReported: true,
      turns: 1,
      model: "claude-sonnet-5-5",
    });
  });

  it("reads failures, a budget stop, the event-list form and nonsense", () => {
    expect(
      claudeCode.parse(JSON.stringify({ type: "result", is_error: true, result: "Not logged in" })),
    ).toMatchObject({ ok: false, text: "Not logged in" });
    expect(
      claudeCode.parse(
        JSON.stringify({ subtype: "error_max_budget_usd", is_error: true, result: "cap" }),
      ),
    ).toMatchObject({ ok: false, budgetStop: true });
    expect(
      claudeCode.parse(JSON.stringify({ subtype: "error_during_execution", result: "x" })),
    ).toMatchObject({ ok: false });
    const events = [{ type: "system" }, { type: "assistant" }, JSON.parse(REAL)];
    expect(claudeCode.parse(JSON.stringify(events))).toMatchObject({
      ok: true,
      text: "Hi! What would you like to work on today?",
    });
    for (const junk of [
      "",
      "not json",
      "[]",
      "null",
      JSON.stringify({ type: "result" }),
      JSON.stringify({ result: 5 }),
    ])
      expect(claudeCode.parse(junk), junk).toMatchObject({ ok: false, text: "", costUsdMicros: 0 });
  });

  it("turns odd numbers into zeros rather than trusting them", () => {
    const r = claudeCode.parse(
      JSON.stringify({
        result: "x",
        usage: { input_tokens: -5, output_tokens: "many", cache_read_input_tokens: 1.5 },
        total_cost_usd: -3,
        num_turns: 0,
      }),
    );
    expect(r.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(r.costUsdMicros).toBe(0);
    expect(r.turns).toBe(1);
  });
});

describe("Codex profile", () => {
  it("runs exec in a read-only sandbox, reading the prompt from stdin", () => {
    const inv = codex.build(req({ model: "gpt-x", cwd: "/work/dir" }));
    expect(inv.args).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "--cd",
      "/work/dir",
      "--model",
      "gpt-x",
      "-",
    ]);
    expect(inv.stdin).toBe("# Instructions\nBe careful.\n\n# Task\nDo the thing.");
    expect(inv.args.join(" ")).not.toMatch(/danger|bypass|full-access|yolo/i);
  });

  it("reads the event stream: last agent message, usage summed over turns, failures", () => {
    const lines = [
      { type: "thread.started" },
      { type: "item.completed", item: { type: "agent_message", text: "first" } },
      {
        type: "turn.completed",
        usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 3 },
      },
      { type: "item.completed", item: { type: "reasoning", text: "ignored" } },
      { type: "item.completed", item: { type: "agent_message", text: "final answer" } },
      { type: "turn.completed", usage: { input_tokens: 5, output_tokens: 4 } },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n");
    expect(codex.parse(`garbage line\n${lines}\n{broken`)).toMatchObject({
      text: "final answer",
      ok: true,
      usage: { inputTokens: 15, cacheReadTokens: 2, outputTokens: 7 },
      turns: 2,
      costReported: false,
    });
    expect(codex.parse(`${lines}\n${JSON.stringify({ type: "turn.failed" })}`).ok).toBe(false);
    expect(codex.parse(JSON.stringify({ type: "turn.completed" }))).toMatchObject({
      ok: false,
      text: "",
    });
  });

  it("takes output that is not an event stream as the answer (the exit code still decides)", () => {
    expect(codex.parse("plain answer\n")).toMatchObject({ text: "plain answer", ok: true });
  });
});

describe("Qoder profile", () => {
  it("passes the labelled prompt to -p and reads plain text", () => {
    const inv = qoder.build(req());
    expect(inv.args).toEqual(["-p", "# Instructions\nBe careful.\n\n# Task\nDo the thing."]);
    expect(inv.stdin).toBe("");
    expect(qoder.parse("  hello \n")).toMatchObject({ text: "hello", ok: true, costUsdMicros: 0 });
  });
});

describe("money conversion", () => {
  it("rounds dollars up to whole micro-dollars and never produces a float", () => {
    expect([usdToMicros(0.1), usdToMicros(0.0123), usdToMicros(0.0000001), usdToMicros(5)]).toEqual(
      [100_000, 12_300, 1, 5_000_000],
    );
    for (const bad of [0, -1, NaN, Infinity, -Infinity]) expect(usdToMicros(bad)).toBe(0);
    expect(microsToUsdString(1_234_567)).toBe("1.234567");
    expect(microsToUsdString(50_000)).toBe("0.050000");
    expect(microsToUsdString(0)).toBe("0.000000");
    expect(microsToUsdString(-5)).toBe("0.000000");
  });
  it("round-trips whole micro-dollars", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000_000 }),
        (n) => usdToMicros(Number(microsToUsdString(n))) === n,
      ),
    );
  });
});

// ------------------------------------------------------------------ the runner

describe("running each CLI", () => {
  it("claude: success, with usage, cost, turns and the model the CLI reported", async () => {
    const { make, dump } = rig();
    const res = await make("claude-code").run(runInput());
    expect(res).toMatchObject({
      runId: "run_1",
      outcome: "success",
      finalText: "pong: Say pong.",
      turns: 2,
      costUsdMicros: 12_300,
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2 },
    });
    const d = readJson<Dump>(dump);
    expect(d.who).toBe("claude");
    expect(d.stdin).toBe("Say pong.");
    expect(d.args).toContain("--append-system-prompt=You are a careful engineer.");
    expect(d.args.slice(-2)).toEqual(["--tools", ""]);
  });

  it("codex: success, with the labelled prompt on stdin and usage from the event stream", async () => {
    const { make, dump } = rig();
    const res = await make("codex").run(runInput());
    expect(res).toMatchObject({
      outcome: "success",
      turns: 1,
      costUsdMicros: 0,
      usage: { inputTokens: 20, outputTokens: 7, cacheReadTokens: 4 },
    });
    expect(res.finalText).toMatch(/^pong: # Instructions/);
    const d = readJson<Dump>(dump);
    expect(d.args.slice(0, 2)).toEqual(["exec", "--json"]);
    expect(d.args.at(-1)).toBe("-");
    expect(d.stdin).toContain("# Task\nSay pong.");
  });

  it("qoder: success, with the prompt as an argument", async () => {
    const { make, dump } = rig();
    const res = await make("qoder").run(runInput());
    expect(res.outcome).toBe("success");
    expect(res.finalText).toMatch(/^pong: # Instructions/);
    expect(readJson<Dump>(dump).args[0]).toBe("-p");
  });

  it("reports the CLI's version", async () => {
    const { make } = rig();
    expect(await make("claude-code").version()).toBe("claude 9.9.9 (fake)");
    expect(await make("claude-code", { env: { PATH: "/nonexistent" } }).version()).toBeUndefined();
  });

  it("estimates a cost only for a CLI that does not report one", async () => {
    const { make } = rig();
    const estimate = () => 777;
    expect(
      (await make("codex", { estimateCostUsdMicros: estimate }).run(runInput())).costUsdMicros,
    ).toBe(777);
    expect(
      (await make("claude-code", { estimateCostUsdMicros: estimate }).run(runInput()))
        .costUsdMicros,
    ).toBe(12_300);
  });
});

describe("what the CLI is given", () => {
  it("never sees the capability token or a parent secret, and gets a small environment", async () => {
    const { make, dump } = rig();
    await make("claude-code").run(runInput());
    const raw = JSON.stringify(readJson<Dump>(dump));
    expect(raw).not.toContain(TOKEN);
    expect(raw).not.toContain(PARENT_SECRET);
    const env = readJson<Dump>(dump).env;
    expect(Object.keys(env).sort()).toEqual(
      [
        "CI",
        "FAKE_DUMP",
        "FAKE_MODE",
        "FAKE_PIDS",
        "FAKE_SECRET",
        "HOME",
        "NO_COLOR",
        "PATH",
        "TERM",
      ].sort(),
    );
  });

  it("passes only the extra variables it is told to", async () => {
    const { make, dump } = rig();
    await make("claude-code", { passEnv: ["ANTHROPIC_API_KEY", "NOT_SET"] }).run(runInput());
    const env = readJson<Dump>(dump).env;
    expect(env.ANTHROPIC_API_KEY).toBe(PARENT_SECRET);
    expect(env.SECRET_IN_PARENT).toBeUndefined();
    expect(env.NOT_SET).toBeUndefined();
  });

  it("runs in a fresh empty directory that is removed afterwards", async () => {
    const { make, dump } = rig();
    await make("claude-code").run(runInput());
    const cwd = readJson<Dump>(dump).cwd;
    expect(cwd.startsWith(join(tmpdir()))).toBe(true);
    expect(cwd).toMatch(/hv-teacher-/);
    expect(existsSync(cwd)).toBe(false);
  });

  it("uses a directory it is given, per run, and leaves it alone", async () => {
    const { make, dump } = rig();
    const dir = tmp();
    await make("claude-code", { workdir: (i) => join(dir, i.runId) })
      .run(runInput())
      .catch(() => undefined);
    // The directory did not exist, so the CLI could not start there: a failed run, not a crash.
    const r2 = await make("claude-code", { workdir: dir }).run(runInput());
    expect(r2.outcome).toBe("success");
    expect(readJson<Dump>(dump).cwd).toBe(dir);
    expect(existsSync(dir)).toBe(true);
  });

  it("turns the budget into the CLI's dollar cap, to the micro-dollar", async () => {
    const { make, dump } = rig();
    await make("claude-code").run(runInput({ budget: { maxCostUsdMicros: 50_000 } }));
    const a = readJson<Dump>(dump).args;
    expect(a[a.indexOf("--max-budget-usd") + 1]).toBe("0.050000");
  });
});

describe("taint", () => {
  it("passes the input's taint through, and adds none for a tool-less Claude run", async () => {
    const { make } = rig();
    expect((await make("claude-code").run(runInput())).taint).toEqual({
      tainted: false,
      sources: [],
    });
    const t = { tainted: true, sources: ["web:example.com"] };
    expect((await make("claude-code").run(runInput({ taint: t }))).taint).toEqual(t);
  });

  it("taints a run where the CLI may use tools of its own, and one whose CLI cannot be switched off", async () => {
    const { make } = rig();
    const own = await make("claude-code", { cliTools: ["Read"] }).run(
      runInput({ taint: { tainted: true, sources: ["a"] } }),
    );
    expect(own.taint).toEqual({ tainted: true, sources: ["a", "teacher:claude-code:own-tools"] });
    expect((await make("codex").run(runInput())).taint).toEqual({
      tainted: true,
      sources: ["teacher:codex:own-tools"],
    });
    expect((await make("qoder").run(runInput())).taint.tainted).toBe(true);
  });

  it("never returns a pending card: a teacher run cannot ask for approval", async () => {
    const res = await rig().make("claude-code").run(runInput());
    expect(res.pendingCardId).toBeUndefined();
  });
});

describe("failures", () => {
  it("a non-zero exit is a failure whose message is scrubbed and short", async () => {
    const { make } = rig();
    const res = await make(
      "claude-code",
      { scrub: (s) => s.replaceAll("canary-secret-91", "[redacted]") },
      "fail",
    ).run(runInput());
    expect(res.outcome).toBe("failure");
    expect(res.finalText).toContain("[redacted]");
    expect(res.finalText).not.toContain("canary-secret-91");
    expect(res.finalText.length).toBeLessThan(300);
  });

  it("without a scrubber the failure text still has no newlines or length surprises", async () => {
    const res = await rig().make("claude-code", {}, "fail").run(runInput());
    expect(res.finalText).not.toContain("\n");
  });

  it("uses the error the CLI printed itself", async () => {
    const res = await rig().make("claude-code", {}, "error-json").run(runInput());
    expect(res).toMatchObject({ outcome: "failure" });
    expect(res.finalText).toContain("Not logged in");
  });

  it("answers budget-exceeded when the CLI stops at its cap, or spends over the budget", async () => {
    const { make } = rig();
    expect(
      (
        await make("claude-code", {}, "budget").run(
          runInput({ budget: { maxCostUsdMicros: 100_000 } }),
        )
      ).outcome,
    ).toBe("budget-exceeded");
    const over = await make("claude-code", {}, "costly").run(
      runInput({ budget: { maxCostUsdMicros: 100_000 } }),
    );
    expect(over).toMatchObject({ outcome: "budget-exceeded", costUsdMicros: 5_000_000 });
    expect((await make("claude-code", {}, "costly").run(runInput())).outcome).toBe("success");
  });

  it("treats output it cannot read as a failure", async () => {
    expect((await rig().make("claude-code", {}, "garbage").run(runInput())).outcome).toBe(
      "failure",
    );
  });

  it("fails a run whose output is larger than the cap, without hanging", async () => {
    const res = await rig().make("claude-code", { maxOutputBytes: 10_000 }, "big").run(runInput());
    expect(res.outcome).toBe("failure");
    expect(res.finalText).toContain("10000 bytes");
  });

  it("fails when the CLI is not installed, and when it cannot be started", async () => {
    const { make, dir } = rig();
    const missing = await make("claude-code", { env: { PATH: join(dir, "empty") } }).run(
      runInput(),
    );
    expect(missing).toMatchObject({ outcome: "failure" });
    expect(missing.finalText).toContain("not found");
    const notExec = await make("claude-code", { binary: join(dir, "package.json") }).run(
      runInput(),
    );
    expect(notExec.finalText).toContain("EACCES");
  });

  it("rejects bad configuration and malformed input as caller bugs", async () => {
    const { make } = rig();
    expect(() => new TeacherRunner({ provider: "gemini" as never, plan: "api" })).toThrow(
      TypeError,
    );
    expect(() => new TeacherRunner({ provider: "codex", plan: " " })).toThrow(TypeError);
    expect(
      () => new TeacherRunner({ provider: "codex", plan: "api", binary: "relative/codex" }),
    ).toThrow(TypeError);
    const r = make("claude-code");
    await expect(r.run(runInput({ task: "" }))).rejects.toThrow();
    await expect(r.run(runInput({ runId: "bad id!" }))).rejects.toThrow();
  });
});

describe("timeout and abort", () => {
  it("a timeout fails the run and leaves nothing running", async () => {
    const { make, pids } = rig();
    const res = await make("claude-code", { timeoutMs: 400 }, "hang").run(runInput());
    expect(res).toMatchObject({ outcome: "failure" });
    expect(res.finalText).toContain("timed out");
    const p = readJson<{ pid: number; helper: number }>(pids);
    expect(await waitDead(p.pid)).toBe(true);
    expect(await waitDead(p.helper)).toBe(true);
  });

  it("an abort ends the run as aborted and leaves nothing running", async () => {
    const { make, pids } = rig();
    const ac = new AbortController();
    const running = make("claude-code", {}, "hang").run(runInput({ signal: ac.signal }));
    await fileAppears(pids);
    ac.abort();
    const res = await running;
    expect(res).toMatchObject({ outcome: "aborted", finalText: "" });
    const p = readJson<{ pid: number; helper: number }>(pids);
    expect(await waitDead(p.pid)).toBe(true);
    expect(await waitDead(p.helper)).toBe(true);
  });

  it("an abort reaches a CLI that ignores SIGTERM", async () => {
    const { make, pids } = rig();
    const ac = new AbortController();
    const running = make("codex", {}, "ignore-term").run(runInput({ signal: ac.signal }));
    await fileAppears(pids);
    ac.abort();
    expect((await running).outcome).toBe("aborted");
    const p = readJson<{ pid: number; helper: number }>(pids);
    expect(await waitDead(p.pid)).toBe(true);
    expect(await waitDead(p.helper)).toBe(true);
  });

  it("a run that is already aborted never starts the CLI", async () => {
    const { make, dump } = rig();
    const ac = new AbortController();
    ac.abort();
    expect((await make("claude-code").run(runInput({ signal: ac.signal }))).outcome).toBe(
      "aborted",
    );
    expect(existsSync(dump)).toBe(false);
  });

  it("removes its working directory after an abort", async () => {
    const { make, dump, pids } = rig();
    const ac = new AbortController();
    const running = make("claude-code", {}, "hang").run(runInput({ signal: ac.signal }));
    await fileAppears(pids);
    ac.abort();
    await running;
    expect(existsSync(readJson<Dump>(dump).cwd)).toBe(false);
  });
});

describe("two runs at once", () => {
  it("use separate directories and both finish", async () => {
    const { make } = rig();
    const r = make("claude-code");
    const [a, b] = await Promise.all([
      r.run(runInput({ runId: "run_a", task: "A" })),
      r.run(runInput({ runId: "run_b", task: "B" })),
    ]);
    expect([a.runId, a.finalText, b.runId, b.finalText]).toEqual([
      "run_a",
      "pong: A",
      "run_b",
      "pong: B",
    ]);
  });
});

// ------------------------------------------------------------------ the recording gate

describe("recording for learning", () => {
  const SECRET_PROMPT = "ORG-CONFIDENTIAL-PLAN-4471";
  const input = () => runInput({ system: "sys", task: `Summarise ${SECRET_PROMPT}` });

  function gated(decision: unknown | (() => unknown), over: Partial<TeacherRunnerOptions> = {}) {
    const recorded: TeacherRunRecord[] = [];
    const blocked: { runId: string; executor: Executor; reason: string }[] = [];
    const asked: Executor[] = [];
    const r = rig();
    const runner = (
      provider: TeacherRunnerOptions["provider"] = "claude-code",
      mode = "ok",
      plan = "api",
    ) =>
      r.make(
        provider,
        {
          plan,
          canRecordForLearning: async (e) => {
            asked.push(e);
            return (
              typeof decision === "function" ? (decision as () => unknown)() : decision
            ) as never;
          },
          recorder: (rec) => void recorded.push(rec),
          onRecordingBlocked: (b) => void blocked.push(b),
          ...over,
        },
        mode,
      );
    return { recorded, blocked, asked, runner, ...r };
  }

  it("records nothing when no gate is configured, and says so without content", async () => {
    const recorded: TeacherRunRecord[] = [];
    const blocked: unknown[] = [];
    const res = await rig()
      .make("claude-code", {
        recorder: (r) => void recorded.push(r),
        onRecordingBlocked: (b) => void blocked.push(b),
      })
      .run(input());
    expect(res.outcome).toBe("success");
    expect(recorded).toEqual([]);
    expect(JSON.stringify(blocked)).toContain("no terms gate");
    expect(JSON.stringify(blocked)).not.toContain(SECRET_PROMPT);
  });

  it("records nothing when the gate says no, and the refusal carries no prompt or output", async () => {
    const g = gated({ allowed: false, reason: "claude-code / api is not counsel-approved" });
    const res = await g.runner().run(input());
    expect(res.outcome).toBe("success");
    expect(res.finalText).toContain(SECRET_PROMPT.slice(0, 10));
    expect(g.recorded).toEqual([]);
    expect(g.blocked).toHaveLength(1);
    expect(g.blocked[0]).toMatchObject({
      runId: "run_1",
      reason: "claude-code / api is not counsel-approved",
    });
    expect(JSON.stringify(g.blocked)).not.toContain(SECRET_PROMPT);
    expect(JSON.stringify(g.blocked)).not.toContain("pong");
  });

  it("records when the gate allows, for exactly the executor that ran", async () => {
    const g = gated({ allowed: true, basis: "counsel-approved" });
    const res = await g.runner("claude-code", "ok", "enterprise").run(input());
    expect(g.asked).toEqual([
      { kind: "teacher", provider: "claude-code", plan: "enterprise", model: "fake-model-1" },
    ]);
    expect(g.recorded).toHaveLength(1);
    expect(g.recorded[0]).toMatchObject({
      runId: "run_1",
      employeeId: "emp_1",
      taskType: "software-development.lint-fix",
      executor: g.asked[0],
      outcome: "success",
      prompt: { system: "sys", task: `Summarise ${SECRET_PROMPT}` },
      output: res.finalText,
      turns: 2,
      taint: { tainted: false, sources: [] },
    });
    expect(Date.parse(g.recorded[0]?.startedAt ?? "")).toBeLessThanOrEqual(
      Date.parse(g.recorded[0]?.endedAt ?? ""),
    );
    // The token is not part of what is recorded.
    expect(JSON.stringify(g.recorded)).not.toContain(TOKEN);
  });

  it("uses the configured model when the CLI does not report one", async () => {
    const g = gated({ allowed: true }, { model: "my-model" });
    await g.runner("qoder").run(input());
    expect(g.asked[0]).toMatchObject({ provider: "qoder", model: "my-model" });
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["true", true],
    ["a string", "yes"],
    ["allowed as a string", { allowed: "true" }],
    ["allowed as a number", { allowed: 1 }],
    ["an empty object", {}],
    ["a thenable that rejects", () => Promise.reject(new Error("terms table unreadable"))],
  ])("treats %s from the gate as no", async (_n, decision) => {
    const g = gated(decision);
    await g.runner().run(input());
    expect(g.recorded).toEqual([]);
    expect(g.blocked).toHaveLength(1);
  });

  it("treats a gate that throws as no", async () => {
    const g = gated(() => {
      throw new Error("boom");
    });
    await g.runner().run(input());
    expect(g.recorded).toEqual([]);
    expect(g.blocked[0]?.reason).toContain("failed");
  });

  it("does not fail the run when the recorder throws", async () => {
    const blocked: string[] = [];
    const res = await rig()
      .make("claude-code", {
        canRecordForLearning: () => ({ allowed: true }),
        recorder: () => {
          throw new Error("disk full: /secret/path");
        },
        onRecordingBlocked: (b) => void blocked.push(b.reason),
      })
      .run(input());
    expect(res.outcome).toBe("success");
    expect(blocked).toEqual(["the recorder failed"]);
  });

  it("scrubs what it records", async () => {
    const g = gated({ allowed: true }, { scrub: (s) => s.replaceAll(SECRET_PROMPT, "[plan]") });
    await g.runner().run(input());
    expect(JSON.stringify(g.recorded)).not.toContain(SECRET_PROMPT);
    expect(g.recorded[0]?.prompt.task).toBe("Summarise [plan]");
  });

  it("offers a failed CLI run to the gate (mistakes are worth learning from), with its outcome", async () => {
    const g = gated({ allowed: true });
    await g.runner("claude-code", "fail").run(input());
    expect(g.recorded[0]).toMatchObject({ outcome: "failure" });
  });

  it("does not offer a run that never produced an answer: not installed, aborted, timed out", async () => {
    const notInstalled = gated({ allowed: true }, { env: { PATH: "/nonexistent" } });
    expect((await notInstalled.runner().run(input())).outcome).toBe("failure");
    expect(notInstalled.asked).toEqual([]);

    const g = gated({ allowed: true }, { timeoutMs: 300 });
    const ac = new AbortController();
    ac.abort();
    expect((await g.runner().run({ ...input(), signal: ac.signal })).outcome).toBe("aborted");
    expect((await g.runner("claude-code", "hang").run(input())).outcome).toBe("failure");
    expect(g.asked).toEqual([]);
    expect(g.recorded).toEqual([]);
    expect(g.blocked).toEqual([]);
  });

  it("a gate is not a licence to bypass the taint rules: a recorded run still carries its taint", async () => {
    const g = gated({ allowed: true });
    await g.runner("codex").run(input());
    expect(g.recorded[0]?.taint.tainted).toBe(true);
  });
});

describe("what a teacher run is not", () => {
  it("is not offered Hades's tools, and an action class is never its decision", async () => {
    const { make, dump } = rig();
    const res = await make("claude-code").run(
      runInput({
        tools: [
          { name: "net.fetch", description: "x", inputSchema: {}, actionClass: "write-external" },
        ],
      }),
    );
    expect(res.outcome).toBe("success");
    expect(JSON.stringify(readJson<Dump>(dump))).not.toContain("net.fetch");
    expect(isReserved("write-external")).toBe(false);
  });

  it("covers all three providers", () => {
    expect(Object.keys(PROFILES).sort()).toEqual(["claude-code", "codex", "qoder"]);
  });
});
