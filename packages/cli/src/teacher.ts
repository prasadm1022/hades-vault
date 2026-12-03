/**
 * `hades run --teacher <claude-code|codex|qoder>`: the stages of a ticket are done by a coding
 * agent's CLI, run headlessly by `TeacherRunner` (`@hades/adapters`), instead of by the company's
 * own model. This file only builds that runner with the terms gate in front of it.
 *
 * Two questions, asked in this order, both answered by `@hades/learning`'s `TermsTable`:
 *  1. May this teacher be run unattended at all? A row whose terms say automation is not allowed
 *     refuses the run before any process starts.
 *  2. May what it did be recorded for learning? Asked after each run, by the runner, with the
 *     executor (provider and plan). The default table approves nothing, so by default nothing is
 *     recorded; only a counsel-approved row, in a table the caller supplies, says yes.
 *
 * An allowed run goes to `ctx.recordTeacherRun` if the context has one, else to the learning
 * store (`record`, from `learning.ts`, when `hades learn on` and the passphrase are there), and
 * is otherwise dropped, with a line that says so. The plan is required, never guessed: it is half
 * the key of the terms row, and a wrong guess could record a run under a plan counsel did approve.
 */
import {
  TEACHER_PROVIDERS,
  TeacherRunner,
  type TeacherProvider,
  type TeacherRunRecord,
} from "@hades/adapters";
import { DEFAULT_TERMS } from "@hades/learning";
import { scrub } from "@hades/vault";
import type { CliContext } from "./context";
import { CliError, ExitCode } from "./exit";
import { clean } from "./io";

export const TEACHER_PLANS = ["api", "subscription", "enterprise"] as const;

export interface TeacherFlags {
  teacher: string | undefined;
  plan: string | undefined;
  model: string | undefined;
}

/** Validates the flags; returns undefined when no teacher was asked for. No process is started. */
export function buildTeacher(
  ctx: CliContext,
  f: TeacherFlags,
  progress: (line: string) => void,
  record?: (record: TeacherRunRecord) => void | Promise<void>,
): TeacherRunner | undefined {
  if (f.teacher === undefined) {
    if (f.plan !== undefined || f.model !== undefined) {
      throw new CliError(ExitCode.usage, "--teacher-plan and --teacher-model go with --teacher");
    }
    return undefined;
  }
  if (!(TEACHER_PROVIDERS as readonly string[]).includes(f.teacher)) {
    throw new CliError(
      ExitCode.usage,
      `--teacher is one of: ${TEACHER_PROVIDERS.join(", ")} (not ${clean(f.teacher).slice(0, 40)})`,
    );
  }
  if (f.plan === undefined || !(TEACHER_PLANS as readonly string[]).includes(f.plan)) {
    throw new CliError(
      ExitCode.usage,
      `--teacher needs --teacher-plan ${TEACHER_PLANS.join("|")}: the terms you run it under`,
      "It decides which row of the terms table applies; it is never guessed.",
    );
  }
  if (f.model !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/.test(f.model)) {
    throw new CliError(ExitCode.usage, "--teacher-model is not a model name");
  }
  const provider = f.teacher as TeacherProvider;
  const terms = ctx.terms ?? DEFAULT_TERMS;
  const recorder = ctx.recordTeacherRun ?? record;
  const row = terms.get(provider, f.plan);
  if (row?.automationAllowed === "no") {
    throw new CliError(
      ExitCode.denied,
      `the terms for ${provider} / ${f.plan} forbid running it unattended (source ${row.sourceUrl}, as of ${row.asOf})`,
    );
  }
  return new TeacherRunner({
    provider,
    plan: f.plan,
    ...(f.model ? { model: f.model } : {}),
    // The CLI is found on this PATH and nothing else of the environment is handed to it.
    env: ctx.env,
    scrub: (text) => scrub(text),
    clock: { now: ctx.now },
    // The gate: nothing is recorded unless the table says this provider and plan may be.
    canRecordForLearning: (executor) => terms.canRecord(executor),
    ...(recorder ? { recorder } : {}),
    onRecordingBlocked: (info) =>
      progress(
        `  not recorded for learning (${info.executor.provider}/${info.executor.plan}): ${clean(info.reason).slice(0, 200)}`,
      ),
  });
}
