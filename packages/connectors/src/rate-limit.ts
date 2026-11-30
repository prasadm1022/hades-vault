import type { ConnectorDeps } from "./deps";
import { ConnectorError } from "./errors";

export interface RateLimit {
  /** At most this many requests in any window of `perMs`. */
  requests: number;
  perMs: number;
}

/**
 * Sliding-window limiter: a request at time t is allowed when fewer than `requests` requests
 * started in (t - perMs, t]. Retries count, because the service sees them. The check and the
 * stamp happen with no await between them, so concurrent callers cannot overshoot.
 */
export class RateLimiter {
  private readonly stamps: number[] = [];

  constructor(
    private readonly limit: RateLimit,
    private readonly deps: Pick<ConnectorDeps, "now" | "sleep">,
  ) {
    if (!(limit.requests >= 1) || !(limit.perMs >= 1) || !Number.isInteger(limit.requests))
      throw new TypeError("rate limit needs positive integer requests and perMs");
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    // A sleep that returns without time passing would loop forever on already-resolved promises
    // (starving the event loop). A real wait needs a handful of turns; this many means a bad clock.
    for (let turns = 0; ; turns++) {
      if (turns > 10_000)
        throw new ConnectorError("invalid-config", {}, "the clock does not advance");
      const now = this.deps.now();
      while (this.stamps.length > 0 && (this.stamps[0] as number) <= now - this.limit.perMs)
        this.stamps.shift();
      if (this.stamps.length < this.limit.requests) {
        this.stamps.push(now);
        return;
      }
      const wait = (this.stamps[0] as number) + this.limit.perMs - now;
      await this.deps.sleep(Math.max(1, wait), signal, "rate-limit");
    }
  }
}
