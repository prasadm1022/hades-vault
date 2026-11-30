import { ConnectorError } from "../errors";
import type { ConnectorDeps, SleepReason } from "../deps";

interface Timer {
  at: number;
  seq: number;
  wake: () => void;
}

/**
 * Virtual time for connector tests. `now()` moves only when every task is waiting on a timer: the
 * earliest timer then fires and the clock jumps to it, so concurrent sleepers overlap the way real
 * ones do, and nothing waits in real time (the driver yields with `setImmediate`, which is not a
 * sleep).
 */
export class FakeTime {
  private t: number;
  private timers: Timer[] = [];
  private driving = false;
  private seq = 0;
  readonly sleeps: { ms: number; reason: SleepReason | undefined }[] = [];
  /** Called when a sleep starts; a test can abort a call from here. */
  onSleep?: (ms: number, reason: SleepReason | undefined) => void;

  constructor(start: number = Date.UTC(2026, 10, 30, 12, 0, 0)) {
    this.t = start;
  }

  readonly now = (): number => this.t;

  readonly sleep = (ms: number, signal?: AbortSignal, reason?: SleepReason): Promise<void> => {
    if (signal?.aborted) return Promise.reject(new ConnectorError("aborted"));
    this.sleeps.push({ ms, reason });
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        this.timers = this.timers.filter((x) => x !== timer);
        reject(new ConnectorError("aborted"));
      };
      const timer: Timer = {
        at: this.t + Math.max(0, ms),
        seq: this.seq++,
        wake: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.timers.push(timer);
      this.onSleep?.(ms, reason);
      this.drive();
    });
  };

  private drive(): void {
    if (this.driving) return;
    this.driving = true;
    setImmediate(() => {
      this.driving = false;
      this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = this.timers.shift();
      if (!next) return;
      this.t = Math.max(this.t, next.at);
      next.wake();
      if (this.timers.length > 0) this.drive();
    });
  }

  /** Sleep durations by reason, in order. */
  slept(reason: SleepReason): number[] {
    return this.sleeps.filter((s) => s.reason === reason).map((s) => s.ms);
  }

  /** Dependencies for a connector. `random` is fixed so backoff is an exact sequence. */
  deps(random: () => number = () => 1): ConnectorDeps {
    return { now: this.now, sleep: this.sleep, random };
  }
}
