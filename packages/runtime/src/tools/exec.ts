/**
 * `exec.run`: run one program (argv, no shell string) in the workspace.
 *
 * Two layers make sure it is never silent without a sandbox:
 * 1. Naming. With a sandbox the call is presented to the gateway as `exec.run` (catalog:
 *    write-local). Without one it is presented as `exec.unsandboxed`, which the catalog does not
 *    know, so it classifies as irreversible: a human-approved card for every call, and none at all
 *    in a tainted run.
 * 2. This file. Even if a gateway authorizes `exec.unsandboxed` without a card, the tool refuses to
 *    run on the host unless the gateway consumed a receipt for this exact call.
 */
import { stat } from "node:fs/promises";
import { z } from "zod";
import { CLEAN_TAINT, type Taint } from "@hades/schemas";
import { clipOutput, minimalEnv, nodeCommandRunner, type CommandRunner } from "./command";
import { nodePathFs, PathDeniedError, PathGuard, type PathFs } from "./path";
import {
  jsonSchema,
  parseArgs,
  ToolInputError,
  type LocalTool,
  type ToolExecResult,
} from "./registry";
import type { SandboxPolicy } from "../sandbox";

export const EXEC_SANDBOXED = "exec.run";
export const EXEC_UNSANDBOXED = "exec.unsandboxed";

const Args = z.object({
  argv: z
    .array(z.string().max(4096))
    .min(1)
    .max(64)
    .describe("Program and arguments. No shell: pipes, globs and `&&` do not work."),
  cwd: z.string().optional().describe("Working directory inside the workspace."),
  timeoutMs: z.int().min(100).max(600_000).optional(),
});

export interface ExecToolOptions {
  policy: SandboxPolicy;
  /** Host runner for the ask-first path (tests inject a fake). */
  hostRun?: CommandRunner;
  pathFs?: PathFs;
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
  maxOutputChars?: number;
}

export function createExecTool(o: ExecToolOptions): LocalTool {
  const hostRun = o.hostRun ?? nodeCommandRunner;
  const maxChars = o.maxOutputChars ?? 64 * 1024;
  return {
    executor: "local",
    spec: {
      name: EXEC_SANDBOXED,
      description:
        "Run a program (argv array, no shell) in the workspace. Runs in a container when one is " +
        "available; without one every call needs human approval.",
      inputSchema: jsonSchema(Args),
      actionClass: "write-local",
    },
    gatewayName: async () =>
      (await o.policy.resolve()).mode === "sandboxed" ? EXEC_SANDBOXED : EXEC_UNSANDBOXED,
    async execute(raw, ctx): Promise<ToolExecResult> {
      try {
        const a = parseArgs(Args, raw);
        const timeoutMs = Math.min(
          a.timeoutMs ?? o.defaultTimeoutMs ?? 60_000,
          o.maxTimeoutMs ?? 600_000,
        );
        const guard = await PathGuard.create(ctx.constraints.roots, o.pathFs ?? nodePathFs);
        const cwd = await guard.resolve(a.cwd ?? guard.roots[0]);
        if (!cwd.exists || !(await stat(cwd.real)).isDirectory())
          throw new ToolInputError("cwd is not a directory");

        const mode = await o.policy.resolve();
        let res: {
          exitCode: number | null;
          stdout: string;
          stderr: string;
          timedOut: boolean;
          truncated: boolean;
        };
        let taint: Taint = CLEAN_TAINT;
        if (mode.mode === "sandboxed") {
          if (ctx.authorizedTool !== EXEC_SANDBOXED)
            return {
              content: "exec was authorized for a different sandbox mode; retry the call",
              isError: true,
            };
          res = await mode.adapter.run({
            argv: a.argv,
            cwd: cwd.real,
            roots: guard.roots,
            timeoutMs,
            maxOutputBytes: 4 * 1024 * 1024,
            env: minimalEnv(),
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          });
          if (mode.adapter.network !== "none") taint = { tainted: true, sources: ["exec:network"] };
        } else {
          if (ctx.authorizedTool !== EXEC_UNSANDBOXED || !ctx.receiptId)
            return {
              content: `exec without a sandbox (${mode.reason}) needs a human-approved card for this exact call`,
              isError: true,
            };
          const r = await hostRun(a.argv[0] as string, a.argv.slice(1), {
            cwd: cwd.real,
            env: minimalEnv(),
            timeoutMs,
            maxBuffer: 4 * 1024 * 1024,
            signal: ctx.signal,
          });
          res = {
            exitCode: r.code,
            stdout: r.stdout,
            stderr: r.stderr,
            timedOut: r.timedOut,
            truncated: r.truncated,
          };
          // Host processes have the host's network; treat what they print as untrusted.
          taint = { tainted: true, sources: ["exec:host"] };
        }
        const body =
          `exit code: ${res.timedOut ? "timeout" : String(res.exitCode)}${res.truncated ? " (output truncated)" : ""}\n` +
          `--- stdout ---\n${clipOutput(res.stdout, maxChars)}\n--- stderr ---\n${clipOutput(res.stderr, maxChars)}`;
        return {
          content: body,
          isError: res.exitCode !== 0 || res.timedOut,
          ...(taint.tainted ? { taint } : {}),
        };
      } catch (e) {
        if (e instanceof PathDeniedError || e instanceof ToolInputError)
          return { content: e.message, isError: true };
        throw e;
      }
    },
  };
}
