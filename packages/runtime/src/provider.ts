import type { ProviderRequest, ProviderResponse } from "@hades/schemas";
import { AbortError, ProviderError, isProviderError } from "./errors";

export interface ProviderCallOptions {
  signal?: AbortSignal;
  /** Capability token for the run; forwarded to the egress port, never interpreted here. */
  token: string;
}

/** A model backend. Implementations hold no secrets: network goes through `EgressPort`. */
export interface Provider {
  /** Stable id used for pricing lookups, e.g. "anthropic", "openai", "scripted". */
  readonly id: string;
  complete(req: ProviderRequest, opts: ProviderCallOptions): Promise<ProviderResponse>;
}

/** Sleep that can be faked in tests and cancelled by a signal. */
export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

export const realSleep: SleepFn = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortError());
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new AbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

export interface RetryOptions {
  /** Total attempts including the first. Default 4. */
  maxAttempts?: number;
  /** First backoff delay. Default 500 ms. */
  baseDelayMs?: number;
  /** Cap for any single delay. Default 20 s. */
  maxDelayMs?: number;
  sleep?: SleepFn;
  /** Source of randomness in [0, 1) for jitter; injectable for deterministic tests. */
  random?: () => number;
}

/**
 * Exponential backoff with full jitter: delay = random * min(max, base * 2^attempt), but never
 * less than a server-provided retry-after. Retries only errors marked retryable (429, 5xx,
 * network); other 4xx fail at once because repeating a bad request cannot help.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: RetryOptions & {
    signal?: AbortSignal;
    onRetry?: (e: ProviderError, delayMs: number) => void;
  } = {},
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 4;
  const base = opts.baseDelayMs ?? 500;
  const cap = opts.maxDelayMs ?? 20_000;
  const sleep = opts.sleep ?? realSleep;
  const random = opts.random ?? Math.random;
  for (let attempt = 0; ; attempt++) {
    if (opts.signal?.aborted) throw new AbortError();
    try {
      return await fn(attempt);
    } catch (e) {
      if (!isProviderError(e) || !e.retryable || attempt + 1 >= maxAttempts) throw e;
      const backoff = Math.floor(random() * Math.min(cap, base * 2 ** attempt));
      const delay = Math.min(cap, Math.max(backoff, e.retryAfterMs ?? 0));
      opts.onRetry?.(e, delay);
      await sleep(delay, opts.signal);
    }
  }
}

/** Parse a Retry-After header (seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(v: string | undefined, now: Date = new Date()): number | undefined {
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const at = Date.parse(v);
  if (Number.isFinite(at)) return Math.max(0, at - now.getTime());
  return undefined;
}

/** Case-insensitive header lookup. */
export function header(h: Record<string, string>, name: string): string | undefined {
  const n = name.toLowerCase();
  for (const [k, v] of Object.entries(h)) if (k.toLowerCase() === n) return v;
  return undefined;
}
