/**
 * `TeacherRunner`: an `AgentRunnerPort` whose brain is a coding-agent CLI run headlessly (HV-059).
 *
 * What it promises:
 * - The CLI is a pure brain by default. It is started with its own tools switched off where the CLI
 *   allows it, in an empty private directory, with a minimal environment that names nothing else.
 *   Hades's tools are not offered to it; its answer is text that the org applies through the
 *   gateway. A run that lets the CLI use tools of its own (`cliTools`) is tainted.
 * - The run's capability token is never sent to the CLI: not in argv, not in the environment, not
 *   in the prompt. Neither is any Hades secret; the CLI authenticates itself.
 * - No shell, an argument array, a timeout, capped output, and the whole process group is killed on
 *   timeout and on abort.
 * - A run is handed to the learning recorder only when the injected terms gate allows exactly this
 *   provider and plan. With no gate, a gate that says no, one that throws, or one whose answer is
 *   not exactly `{ allowed: true }`, nothing is recorded, and what is reported about the refusal
 *   carries no prompt or output.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  CLEAN_TAINT,
  Id,
  mergeTaint,
  type AgentRunnerPort,
  type ClockPort,
  type Executor,
  type RunInput,
  type RunResult,
  type Taint,
  type Usage,
} from "@hades/schemas";
import { locateCli } from "./locate";
import { runProcess, type ProcessOptions, type ProcessResult } from "./process";
import {
  PROFILES,
  microsToUsdString,
  type ParsedOutput,
  type TeacherProfile,
  type TeacherProvider,
} from "./profiles";

/** The shape of `@hades/learning`'s `RecordingDecision`, without importing it. Only `allowed: true` records. */
export type RecordingDecisionLike =
  | { allowed: true; [k: string]: unknown }
  | { allowed: false; reason?: string; [k: string]: unknown };

/** Everything a learning recorder may keep from a run. Scrubbed. Never built when the gate says no. */
export interface TeacherRunRecord {
  runId: string;
  employeeId: string;
  ticketId?: string;
  taskType: string;
  executor: Executor;
  outcome: RunResult["outcome"];
  prompt: { system: string; task: string };
  output: string;
  usage: Usage;
  costUsdMicros: number;
  turns: number;
  taint: Taint;
  startedAt: string;
  endedAt: string;
}

export interface TeacherRunnerOptions {
  provider: TeacherProvider;
  /** The terms plan this teacher runs under (`api`, `subscription`, `enterprise`): half of the gate's key. */
  plan: string;
  model?: string;
  /** Absolute path of the CLI. Default: found on PATH. */
  binary?: string;
  /** Where PATH and `passEnv` values come from. Default: this process's environment. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Extra variable names copied from `env` into the CLI's environment, e.g. its API key variable. */
  passEnv?: readonly string[];
  /** Fixed non-secret variables for the CLI. */
  childEnv?: Readonly<Record<string, string>>;
  /** Where the CLI runs. Default: a fresh empty directory, removed afterwards. */
  workdir?: string | ((input: RunInput) => string);
  /** Tools the CLI may use itself, outside the gateway. Default none; any makes the run tainted. */
  cliTools?: readonly string[];
  timeoutMs?: number;
  killGraceMs?: number;
  closeGraceMs?: number;
  /** Cap on the CLI's output; more fails the run. Default 4 MiB. */
  maxOutputBytes?: number;
  /** Applied to everything that leaves this class as text: the answer, errors, recorded content. */
  scrub?: (text: string) => string;
  /** Dollars for a CLI that does not report them (Codex, Qoder). Default: unknown, reported as 0. */
  estimateCostUsdMicros?: (e: { provider: string; model: string; usage: Usage }) => number;
  /** The terms gate (`@hades/learning`'s `TermsTable.canRecord`, wired by the CLI). */
  canRecordForLearning?: (
    executor: Executor,
  ) => RecordingDecisionLike | Promise<RecordingDecisionLike>;
  /** Receives the run, only when the gate allowed it. A throw here never fails the run. */
  recorder?: (record: TeacherRunRecord) => void | Promise<void>;
  /** Told when a run was not recorded. Carries ids, the executor and a reason, never content. */
  onRecordingBlocked?: (info: {
    runId: string;
    executor: Executor;
    reason: string;
  }) => void | Promise<void>;
  clock?: ClockPort;
  /** For tests: replace the process runner. */
  runProcess?: (o: ProcessOptions) => Promise<ProcessResult>;
}

const Input = z.object({
  runId: Id,
  employeeId: Id,
  taskType: z.string().min(1).max(200),
  system: z.string().max(400_000),
  task: z.string().min(1).max(400_000),
});

const SAFE_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
] as const;

const oneLine = (s: string, max: number): string => s.replace(/\s+/g, " ").trim().slice(0, max);
const MAX_TEXT = 200_000;

export class TeacherRunner implements AgentRunnerPort {
  private readonly profile: TeacherProfile;
  private readonly run_: (o: ProcessOptions) => Promise<ProcessResult>;
  private readonly clock: ClockPort;
  private located: Promise<string | undefined> | undefined;

  constructor(private readonly o: TeacherRunnerOptions) {
    const profile = PROFILES[o.provider];
    if (!profile) throw new TypeError(`unknown teacher provider: ${String(o.provider)}`);
    if (!o.plan.trim()) throw new TypeError("a teacher plan is required (it keys the terms gate)");
    if (o.binary !== undefined && !o.binary.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(o.binary))
      throw new TypeError("binary must be an absolute path");
    this.profile = profile;
    this.run_ = o.runProcess ?? runProcess;
    this.clock = o.clock ?? { now: () => new Date() };
  }

  /** The CLI's absolute path, or undefined when it is not installed. Looked up once. */
  locate(): Promise<string | undefined> {
    this.located ??= this.o.binary
      ? Promise.resolve(this.o.binary)
      : locateCli(this.profile.binaries, { env: this.o.env ?? process.env });
    return this.located;
  }

  /** `<cli> --version`, for diagnostics. Undefined when the CLI is missing or does not answer. */
  async version(): Promise<string | undefined> {
    const file = await this.locate();
    if (!file) return undefined;
    const r = await this.run_({
      file,
      args: this.profile.versionArgs,
      cwd: tmpdir(),
      env: this.childEnvironment(),
      timeoutMs: 15_000,
      maxStdoutBytes: 4096,
    });
    return r.code === 0 ? oneLine(this.scrub(r.stdout), 200) || undefined : undefined;
  }

  private scrub(s: string): string {
    return this.o.scrub ? this.o.scrub(s) : s;
  }

  /** A minimal environment: the safe names, then what the caller listed, then fixed values. */
  private childEnvironment(): Record<string, string> {
    const src = this.o.env ?? process.env;
    const env: Record<string, string> = { TERM: "dumb", NO_COLOR: "1", CI: "1" };
    for (const k of [...SAFE_ENV, ...(this.o.passEnv ?? [])]) {
      const v = src[k];
      if (typeof v === "string") env[k] = v;
    }
    return { ...env, ...(this.o.childEnv ?? {}) };
  }

  async run(input: RunInput): Promise<RunResult> {
    // Malformed input is a caller bug, not a run outcome: throw, as the agent loop does.
    const parsed = Input.parse(input);
    const startedAt = this.clock.now();
    const provider = this.o.provider;
    const cliTools = this.o.cliTools ?? [];
    const budget = input.budget?.maxCostUsdMicros;

    // The CLI may use tools of its own only if it was told to; a CLI that cannot be switched off
    // counts as having them.
    const ownTools = cliTools.length > 0 || !this.profile.canDisableTools;
    const taint: Taint = mergeTaint(
      input.taint ?? CLEAN_TAINT,
      ownTools ? { tainted: true, sources: [`teacher:${provider}:own-tools`] } : CLEAN_TAINT,
    );
    const executor = (model: string | undefined): Executor => ({
      kind: "teacher",
      provider,
      plan: this.o.plan,
      model: model ?? this.o.model ?? "unknown",
    });
    let parsedOut: ParsedOutput | undefined;

    /** `record`: the CLI really ran and answered, so the run is material the gate may release. */
    const finish = async (
      outcome: RunResult["outcome"],
      finalText: string,
      extra: { usage?: Usage; costUsdMicros?: number; turns?: number; record?: boolean } = {},
    ): Promise<RunResult> => {
      const usage = extra.usage ?? {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      const result: RunResult = {
        runId: parsed.runId,
        outcome,
        finalText: this.scrub(finalText).slice(0, MAX_TEXT),
        usage,
        costUsdMicros: extra.costUsdMicros ?? 0,
        turns: extra.turns ?? 0,
        taint,
      };
      if (extra.record)
        await this.maybeRecord(input, executor(parsedOut?.model), result, startedAt);
      return result;
    };

    if (input.signal?.aborted) return finish("aborted", "");

    const file = await this.locate();
    if (!file)
      return finish(
        "failure",
        `the ${provider} CLI was not found on PATH (looked for ${this.profile.binaries.join(", ")})`,
      );

    // The CLI runs somewhere empty unless the caller chose a directory.
    const chosen = typeof this.o.workdir === "function" ? this.o.workdir(input) : this.o.workdir;
    const cwd = chosen ?? (await mkdtemp(join(tmpdir(), "hv-teacher-")));
    try {
      const inv = this.profile.build({
        system: parsed.system,
        task: parsed.task,
        model: this.o.model,
        maxBudgetUsd: budget !== undefined ? microsToUsdString(budget) : undefined,
        cliTools,
        cwd,
      });
      const res = await this.run_({
        file,
        args: inv.args,
        cwd,
        env: this.childEnvironment(),
        stdin: inv.stdin,
        timeoutMs: this.o.timeoutMs ?? 10 * 60_000,
        ...(this.o.killGraceMs !== undefined ? { killGraceMs: this.o.killGraceMs } : {}),
        ...(this.o.closeGraceMs !== undefined ? { closeGraceMs: this.o.closeGraceMs } : {}),
        maxStdoutBytes: this.o.maxOutputBytes ?? 4 * 1024 * 1024,
        ...(input.signal ? { signal: input.signal } : {}),
      });

      if (res.aborted) return finish("aborted", "");
      if (res.spawnError)
        return finish("failure", `the ${provider} CLI could not be started (${res.spawnError})`);
      if (res.timedOut)
        return finish(
          "failure",
          `the ${provider} CLI timed out after ${this.o.timeoutMs ?? 600_000} ms`,
        );
      if (res.stdoutTruncated)
        return finish(
          "failure",
          `the ${provider} CLI wrote more than ${this.o.maxOutputBytes ?? 4 * 1024 * 1024} bytes`,
        );

      parsedOut = this.profile.parse(res.stdout);
      const p = parsedOut;
      const costUsdMicros =
        p.costReported || !this.o.estimateCostUsdMicros
          ? p.costUsdMicros
          : Math.max(
              0,
              Math.ceil(
                this.o.estimateCostUsdMicros({
                  provider,
                  model: p.model ?? this.o.model ?? "unknown",
                  usage: p.usage,
                }),
              ),
            );
      const extra = { usage: p.usage, costUsdMicros, turns: p.turns, record: true };

      if (budget !== undefined && (p.budgetStop || costUsdMicros > budget))
        return finish("budget-exceeded", p.text || "the CLI stopped at its spending cap", extra);
      if (res.code !== 0 || !p.ok) {
        // An error the CLI printed itself is more useful than the exit code; stderr is the fallback.
        const why = p.text || oneLine(res.stderr, 300) || `exit ${String(res.code ?? res.signal)}`;
        return finish("failure", `the ${provider} CLI failed: ${oneLine(why, 500)}`, extra);
      }
      return finish("success", p.text, extra);
    } finally {
      if (chosen === undefined) await rm(cwd, { recursive: true, force: true });
    }
  }

  /** The recording gate. Everything here fails closed, and a blocked run exposes no content. */
  private async maybeRecord(
    input: RunInput,
    executor: Executor,
    result: RunResult,
    startedAt: Date,
  ): Promise<void> {
    const blocked = async (reason: string): Promise<void> => {
      try {
        await this.o.onRecordingBlocked?.({
          runId: result.runId,
          executor,
          reason: oneLine(this.scrub(reason), 300),
        });
      } catch {
        // reporting a refusal must not fail the run
      }
    };
    if (!this.o.canRecordForLearning)
      return blocked("no terms gate is configured, so nothing is recorded");
    let decision: unknown;
    try {
      decision = await this.o.canRecordForLearning(executor);
    } catch {
      return blocked("the terms gate failed, so nothing is recorded");
    }
    const d = decision as { allowed?: unknown; reason?: unknown } | null;
    if (d?.allowed !== true)
      return blocked(
        typeof d?.reason === "string" ? d.reason : "the terms gate did not allow recording",
      );
    if (!this.o.recorder) return;
    try {
      await this.o.recorder({
        runId: result.runId,
        employeeId: input.employeeId,
        ...(input.ticketId ? { ticketId: input.ticketId } : {}),
        taskType: input.taskType,
        executor,
        outcome: result.outcome,
        prompt: {
          system: this.scrub(input.system).slice(0, MAX_TEXT),
          task: this.scrub(input.task).slice(0, MAX_TEXT),
        },
        output: result.finalText,
        usage: result.usage,
        costUsdMicros: result.costUsdMicros,
        turns: result.turns,
        taint: result.taint,
        startedAt: startedAt.toISOString(),
        endedAt: this.clock.now().toISOString(),
      });
    } catch {
      await blocked("the recorder failed");
    }
  }
}
