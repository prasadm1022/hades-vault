import { ConnectorError } from "./errors";

export type SleepReason = "backoff" | "rate-limit";

/**
 * Everything time-shaped a connector uses, injected so that retries, rate limits and tests need
 * no real clock. A connector that sleeps any other way fails the conformance suite.
 */
export interface ConnectorDeps {
  now(): number;
  /** Must reject with `ConnectorError("aborted")` when the signal fires. */
  sleep(ms: number, signal?: AbortSignal, reason?: SleepReason): Promise<void>;
  /** Uniform in [0, 1]. */
  random(): number;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ConnectorError("aborted"));
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ConnectorError("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export const realDeps: ConnectorDeps = {
  now: () => Date.now(),
  sleep: (ms, signal) => abortableSleep(ms, signal),
  random: () => Math.random(),
};

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ConnectorError("aborted");
}
