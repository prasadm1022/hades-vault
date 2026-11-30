import { z } from "zod";

/**
 * Retry policy shared by every connector.
 *
 * Backoff is exponential with full jitter: after the n-th failed attempt the wait is
 * `random() * min(maxDelayMs, baseDelayMs * 2^(n-1))`. The conformance suite fixes `random()` at 1
 * and checks that exact sequence, so every connector that retries must use `backoffDelay`.
 */
export const RetryPolicy = z
  .object({
    /** Total tries, the first included. 1 means never retry. */
    maxAttempts: z.int().min(1).max(10).default(4),
    baseDelayMs: z.int().min(1).max(60_000).default(250),
    maxDelayMs: z.int().min(1).max(600_000).default(10_000),
    /** A `Retry-After` longer than this fails the call instead of sleeping. */
    maxRetryAfterMs: z.int().min(0).max(3_600_000).default(60_000),
  })
  .refine((p) => p.maxDelayMs >= p.baseDelayMs, "maxDelayMs must be at least baseDelayMs");
export type RetryPolicy = z.infer<typeof RetryPolicy>;

/** Statuses worth another try. Everything else (400, 401, 403, 404, 409, 422 ...) is final. */
export const RETRYABLE_STATUSES: readonly number[] = [408, 425, 429, 500, 502, 503, 504];

/** @param failedAttempts how many attempts have failed so far (1 after the first). */
export function backoffDelay(
  failedAttempts: number,
  p: Pick<RetryPolicy, "baseDelayMs" | "maxDelayMs">,
  random: () => number,
): number {
  const cap = Math.min(p.maxDelayMs, p.baseDelayMs * 2 ** Math.max(0, failedAttempts - 1));
  return Math.floor(Math.min(1, Math.max(0, random())) * cap);
}

/** `Retry-After` as milliseconds: delta-seconds or an HTTP date. Anything else is ignored. */
export function parseRetryAfter(value: string | undefined, nowMs: number): number | undefined {
  if (value === undefined) return undefined;
  const v = value.trim();
  if (/^\d{1,9}$/.test(v)) return Number(v) * 1000;
  if (!/^[A-Za-z]{3},/.test(v)) return undefined;
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}
