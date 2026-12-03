/**
 * How each coding-agent CLI is driven headlessly, and how its answer is read.
 *
 * Verification, stated plainly: the Claude Code profile was checked against `claude` 2.1.332 (its
 * `--help` for every flag used, and the shape of one real `--output-format json` answer, which the
 * parser test uses as a fixture). The Codex and Qoder profiles follow those CLIs' documented
 * non-interactive modes as understood when this was written and were NOT run against the real
 * binaries; their tests use fake CLIs that imitate the assumed format. A wrong flag makes the CLI
 * exit non-zero, which is a failed run, never a silent wrong answer.
 *
 * Prompts go in on stdin where the CLI takes them there (and no prompt that starts with `-` can be
 * mistaken for a flag). Two things are on the command line instead, so any local user can read them
 * in `ps` or `/proc/<pid>/cmdline` for as long as the CLI runs (F24): Claude Code's system prompt
 * (the value of `--append-system-prompt=`, up to 60,000 characters; longer goes to stdin) and
 * Qoder's whole prompt (the value of `-p`). Teacher system prompts hold role and charter text, so
 * run teachers as a user no one else shares the machine with. None of these profiles passes a flag
 * that lowers a sandbox or skips a permission check.
 */
import { z } from "zod";
import type { Usage } from "@hades/schemas";

export type TeacherProvider = "claude-code" | "codex" | "qoder";
export const TEACHER_PROVIDERS: readonly TeacherProvider[] = ["claude-code", "codex", "qoder"];

export interface TeacherRequest {
  system: string;
  task: string;
  model?: string | undefined;
  /** Dollar cap as a decimal string, for CLIs that can enforce one. */
  maxBudgetUsd?: string | undefined;
  /** Tools the CLI may use on its own, outside Hades's gateway. Empty: none. */
  cliTools: readonly string[];
  /** The directory the CLI runs in (for CLIs that need to be told). */
  cwd: string;
}

export interface Invocation {
  args: string[];
  stdin: string;
}

export interface ParsedOutput {
  text: string;
  /** The CLI says the run succeeded. */
  ok: boolean;
  /** Set when the CLI stopped on its own spending cap. */
  budgetStop?: boolean;
  usage: Usage;
  /** 0 when the CLI does not report a cost. */
  costUsdMicros: number;
  /** True when `costUsdMicros` came from the CLI. */
  costReported: boolean;
  turns: number;
  model?: string;
}

export interface TeacherProfile {
  provider: TeacherProvider;
  /** Executable names to look for on PATH, best first. */
  binaries: readonly string[];
  versionArgs: readonly string[];
  /** Can this profile keep the CLI from using tools of its own? If not, the run is tainted. */
  canDisableTools: boolean;
  build(req: TeacherRequest): Invocation;
  /** Never throws: unreadable output is a failed parse. */
  parse(stdout: string): ParsedOutput;
}

const ZERO_USAGE: Usage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

/** Dollars (a float from a CLI's JSON) to integer micro-dollars, rounded up so a cap is never optimistic. */
export function usdToMicros(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  // toFixed(3) removes binary noise (0.1 * 1e6 = 100000.00000000001) before the ceiling.
  return Math.ceil(Number((usd * 1e6).toFixed(3)));
}

/** Integer micro-dollars to a decimal dollar string, with no float involved. */
export function microsToUsdString(micros: number): string {
  const m = Math.max(0, Math.floor(micros));
  return `${Math.floor(m / 1_000_000)}.${String(m % 1_000_000).padStart(6, "0")}`;
}

const count = z.number().int().nonnegative().catch(0);

/** A prompt for CLIs with no system-prompt flag: instructions first, labelled, then the task. */
const combined = (r: TeacherRequest): string =>
  r.system.trim() ? `# Instructions\n${r.system.trim()}\n\n# Task\n${r.task}` : r.task;

const parseJson = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};

// ------------------------------------------------------------------ Claude Code

const ClaudeResult = z.looseObject({
  subtype: z.string().optional(),
  is_error: z.boolean().optional(),
  result: z.string().optional(),
  num_turns: z.number().optional(),
  total_cost_usd: z.number().optional(),
  usage: z
    .looseObject({
      input_tokens: count.optional(),
      output_tokens: count.optional(),
      cache_read_input_tokens: count.optional(),
      cache_creation_input_tokens: count.optional(),
    })
    .optional(),
  modelUsage: z.record(z.string(), z.unknown()).optional(),
});

export const claudeCode: TeacherProfile = {
  provider: "claude-code",
  binaries: ["claude"],
  versionArgs: ["--version"],
  canDisableTools: true,
  build(r) {
    const args = ["-p", "--output-format", "json", "--no-session-persistence"];
    if (r.model) args.push("--model", r.model);
    if (r.maxBudgetUsd) args.push("--max-budget-usd", r.maxBudgetUsd);
    // Fits an argument comfortably; anything longer goes in the prompt instead.
    const inline = r.system.trim() !== "" && r.system.length <= 60_000;
    // `=` binds the value to the flag, so a system prompt that starts with `-` stays a value.
    if (inline) args.push(`--append-system-prompt=${r.system}`);
    // `--tools ""` is "no built-in tools". It is the last option, so its list cannot swallow anything.
    if (r.cliTools.length === 0) args.push("--tools", "");
    else args.push("--tools", r.cliTools.join(","), "--allowedTools", r.cliTools.join(","));
    return {
      args,
      stdin: inline || r.system.trim() === "" ? r.task : combined(r),
    };
  },
  parse(stdout) {
    let doc: unknown = parseJson(stdout.trim());
    // Older versions print the whole event list: take the final result event.
    if (Array.isArray(doc))
      doc = [...doc].reverse().find((e) => (e as { type?: unknown } | null)?.type === "result");
    const r = ClaudeResult.safeParse(doc);
    if (!r.success || r.data.result === undefined)
      return {
        text: "",
        ok: false,
        usage: ZERO_USAGE,
        costUsdMicros: 0,
        costReported: false,
        turns: 0,
      };
    const d = r.data;
    const u = d.usage ?? {};
    const model = Object.keys(d.modelUsage ?? {})[0];
    return {
      text: d.result ?? "",
      ok: d.is_error !== true && (d.subtype === undefined || d.subtype === "success"),
      ...(d.subtype === "error_max_budget_usd" ? { budgetStop: true } : {}),
      usage: {
        inputTokens: u.input_tokens ?? 0,
        outputTokens: u.output_tokens ?? 0,
        cacheReadTokens: u.cache_read_input_tokens ?? 0,
        cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
      },
      costUsdMicros: usdToMicros(d.total_cost_usd ?? 0),
      costReported: d.total_cost_usd !== undefined,
      turns: Math.max(1, Math.floor(d.num_turns ?? 1)),
      ...(model ? { model } : {}),
    };
  },
};

// ------------------------------------------------------------------ Codex

const CodexEvent = z.looseObject({
  type: z.string(),
  item: z.looseObject({ type: z.string().optional(), text: z.string().optional() }).optional(),
  usage: z
    .looseObject({
      input_tokens: count.optional(),
      cached_input_tokens: count.optional(),
      output_tokens: count.optional(),
    })
    .optional(),
});

export const codex: TeacherProfile = {
  provider: "codex",
  binaries: ["codex"],
  versionArgs: ["--version"],
  // `--sandbox read-only` keeps it from writing; it can still read the workspace it is given.
  canDisableTools: false,
  build(r) {
    const args = [
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "--cd",
      r.cwd,
    ];
    if (r.model) args.push("--model", r.model);
    // A lone `-` makes it read the instructions from stdin.
    args.push("-");
    return { args, stdin: combined(r) };
  },
  parse(stdout) {
    const lines = stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    let text: string | undefined;
    let failed = false;
    let turns = 0;
    const usage = { ...ZERO_USAGE };
    let sawEvent = false;
    for (const line of lines) {
      const e = CodexEvent.safeParse(parseJson(line));
      if (!e.success) continue;
      sawEvent = true;
      const ev = e.data;
      if (
        ev.type === "item.completed" &&
        ev.item?.type === "agent_message" &&
        ev.item.text !== undefined
      )
        text = ev.item.text;
      if (ev.type === "turn.completed") {
        turns++;
        usage.inputTokens += ev.usage?.input_tokens ?? 0;
        usage.cacheReadTokens += ev.usage?.cached_input_tokens ?? 0;
        usage.outputTokens += ev.usage?.output_tokens ?? 0;
      }
      if (ev.type === "turn.failed" || ev.type === "error") failed = true;
    }
    // Output that is not an event stream at all is taken as the answer; the exit code still decides.
    if (!sawEvent)
      return {
        text: stdout.trim(),
        ok: true,
        usage,
        costUsdMicros: 0,
        costReported: false,
        turns: 1,
      };
    return {
      text: text ?? "",
      ok: !failed && text !== undefined,
      usage,
      costUsdMicros: 0,
      costReported: false,
      turns: Math.max(1, turns),
    };
  },
};

// ------------------------------------------------------------------ Qoder

export const qoder: TeacherProfile = {
  provider: "qoder",
  binaries: ["qodercli", "qoder"],
  versionArgs: ["--version"],
  canDisableTools: false,
  build(r) {
    // Print mode with the prompt as the value of `-p`. Qoder's headless flags are the least
    // verified of the three: the prompt is on the command line because that is the one form known.
    return { args: ["-p", combined(r)], stdin: "" };
  },
  parse(stdout) {
    return {
      text: stdout.trim(),
      ok: true,
      usage: ZERO_USAGE,
      costUsdMicros: 0,
      costReported: false,
      turns: 1,
    };
  },
};

export const PROFILES: Readonly<Record<TeacherProvider, TeacherProfile>> = {
  "claude-code": claudeCode,
  codex,
  qoder,
};
