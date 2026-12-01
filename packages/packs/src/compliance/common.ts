/**
 * Shared bits of the compliance controls. Nothing here holds state.
 *
 * Error messages never carry a recipient address or any other personal data: they name the rule
 * that failed, so they are safe to log.
 */
export type ComplianceErrorCode =
  | "invalid-record"
  | "invalid-config"
  | "duplicate-id"
  | "unknown-record"
  | "not-liftable"
  | "stale-consent"
  | "list-too-large";

export class ComplianceError extends Error {
  constructor(
    readonly code: ComplianceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ComplianceError";
  }
}

export interface Clock {
  now(): Date;
}
export const systemClock: Clock = { now: () => new Date() };

/** How far a timestamp from another machine may run ahead of ours before it is called invalid. */
export const CLOCK_SKEW_MS = 5 * 60_000;

export const DAY_MS = 86_400_000;

/** First line of a zod error, without the offending value. */
export function firstIssue(error: { issues: readonly { path: PropertyKey[]; message: string }[] }) {
  const i = error.issues[0];
  return `${i?.path.join(".") || "root"}: ${i?.message ?? "invalid"}`;
}
