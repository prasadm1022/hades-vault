/**
 * Typed provider failures. Messages are short and never include request bodies or headers, so an
 * error can be logged or put in a trace without leaking prompt content or credentials.
 */
export type ProviderErrorKind =
  | "rate_limited"
  | "overloaded"
  | "server"
  | "network"
  | "timeout"
  | "auth"
  | "invalid_request"
  | "not_found"
  | "client"
  | "bad_response"
  | "aborted"
  | "script";

const RETRYABLE: ReadonlySet<ProviderErrorKind> = new Set([
  "rate_limited",
  "overloaded",
  "server",
  "network",
  "timeout",
]);

export class ProviderError extends Error {
  override readonly name = "ProviderError";
  readonly kind: ProviderErrorKind;
  readonly providerId: string;
  readonly status?: number;
  readonly retryable: boolean;
  /** Server-suggested delay before retrying, if any. */
  readonly retryAfterMs?: number;

  constructor(opts: {
    kind: ProviderErrorKind;
    providerId: string;
    message: string;
    status?: number;
    retryAfterMs?: number;
    retryable?: boolean;
  }) {
    super(
      `${opts.providerId}: ${opts.kind}${opts.status ? ` (${opts.status})` : ""}: ${opts.message}`,
    );
    this.kind = opts.kind;
    this.providerId = opts.providerId;
    if (opts.status !== undefined) this.status = opts.status;
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    this.retryable = opts.retryable ?? RETRYABLE.has(opts.kind);
  }
}

export const isProviderError = (e: unknown): e is ProviderError => e instanceof ProviderError;

/** Map an HTTP status to an error kind. 529 is Anthropic's "overloaded". */
export function kindForStatus(status: number): ProviderErrorKind {
  if (status === 429) return "rate_limited";
  if (status === 529 || status === 503) return "overloaded";
  if (status === 408) return "timeout";
  if (status >= 500) return "server";
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not_found";
  if (status === 400 || status === 413 || status === 422) return "invalid_request";
  return "client";
}

/** Thrown when an operation was cancelled through an AbortSignal. */
export class AbortError extends Error {
  override readonly name = "AbortError";
  constructor(message = "aborted") {
    super(message);
  }
}

export const isAbortError = (e: unknown): boolean =>
  e instanceof AbortError ||
  (e instanceof ProviderError && e.kind === "aborted") ||
  (e instanceof Error && e.name === "AbortError");

/** Truncate a string for inclusion in an error message. */
export const clip = (s: string, n = 200): string => (s.length > n ? `${s.slice(0, n)}...` : s);
