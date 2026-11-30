export type LearningErrorCode =
  | "invalid-input"
  | "not-found"
  | "conflict"
  /** A rule of the learning plane refused the operation (gate, independence, threshold). */
  | "blocked"
  /** The caller may not do this (an agent tried to sign, a judge from the same family). */
  | "forbidden"
  /** Content failed screening (scrubber, scanner, taint). */
  | "unsafe"
  /** A dependency (the registry, a card service) failed; nothing was recorded. */
  | "unavailable";

export class LearningError extends Error {
  constructor(
    readonly code: LearningErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "LearningError";
  }
}

export const fail = (
  code: LearningErrorCode,
  message: string,
  details?: Record<string, unknown>,
): never => {
  throw new LearningError(code, message, details);
};
