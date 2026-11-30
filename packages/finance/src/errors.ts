/**
 * Every rule the engine enforces fails with a LedgerError carrying a stable `code`, so callers
 * (and tests) can branch on the reason instead of parsing messages. Messages never echo free text
 * supplied by the caller beyond ids and amounts, so an error is safe to show to a model or a log.
 */
export type LedgerErrorCode =
  | "INVALID_INPUT"
  | "UNKNOWN_CURRENCY"
  | "CURRENCY_CONFLICT"
  | "DUPLICATE_ACCOUNT"
  | "CHART_RULE"
  | "UNKNOWN_ACCOUNT"
  | "INACTIVE_ACCOUNT"
  | "NOT_POSTABLE"
  | "UNBALANCED"
  | "FX_CLEARING_REQUIRED"
  | "PERIOD_LOCKED"
  | "PERIOD_ORDER"
  | "NOT_CLOSED"
  | "DUPLICATE_ENTRY"
  | "IDEMPOTENCY_CONFLICT"
  | "UNKNOWN_ENTRY"
  | "ALREADY_REVERSED"
  | "BAD_REVERSAL"
  | "CORRUPT"
  | "SNAPSHOT_INVALID"
  | "SNAPSHOT_TAMPERED"
  | "TOTAL_MISMATCH"
  | "DRAFT_TAMPERED";

export class LedgerError extends Error {
  readonly code: LedgerErrorCode;

  constructor(code: LedgerErrorCode, message: string) {
    super(message);
    this.name = "LedgerError";
    this.code = code;
  }
}

/** Throw a LedgerError. A function declaration, so TypeScript narrows after calls to it. */
export function fail(code: LedgerErrorCode, message: string): never {
  throw new LedgerError(code, message);
}
