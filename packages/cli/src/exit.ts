/**
 * Exit codes. Documented in the README and pinned by tests, so scripts can rely on them.
 *
 *   0  ok            the command did what was asked
 *   1  failure       it ran and failed (a refusal from vaultd or org, bad state, `doctor` found a failing check)
 *   2  usage         unknown command, bad flag, missing or extra argument
 *   3  not-initialised  no config yet (run `hades init`) or an unreadable one
 *   4  unavailable   vaultd is not running or not reachable
 *   5  denied        the presence check failed, a human was needed and absent, or policy said no
 *   6  tampered      `audit verify` found a broken chain
 *   7  waiting       it stopped on something only you can answer (a card, a budget, an escalation)
 *   8  auditFailed   `audit check` ran and at least one check found a problem
 *   9  auditError    `audit check` could not run at least one check (and none found a problem)
 * 130  interrupted   Ctrl-C at a prompt
 */
export const ExitCode = {
  ok: 0,
  failure: 1,
  usage: 2,
  notInitialised: 3,
  unavailable: 4,
  denied: 5,
  tampered: 6,
  waiting: 7,
  auditFailed: 8,
  auditError: 9,
  interrupted: 130,
} as const;

export type ExitName = keyof typeof ExitCode;

export const exitName = (code: number): ExitName | "unknown" =>
  (Object.entries(ExitCode).find(([, v]) => v === code)?.[0] as ExitName | undefined) ?? "unknown";

/** A refusal the command wants to report. The message is written by this package and is safe to print. */
export class CliError extends Error {
  constructor(
    readonly exit: number,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "CliError";
  }
}
