/**
 * Per-run call counters, persisted in the Store. `take` checks and increments atomically so two
 * concurrent calls cannot both slip under a cap.
 */
import { sha256Hex } from "@hades/schemas";
import { Mutex, type Store } from "./store";

export interface CounterLimit {
  /** Stable name for the thing being counted (hashed into the key). */
  name: string;
  /** Cap for this counter; undefined means it counts but never blocks. */
  max?: number;
}

export type TakeResult = { ok: true } | { ok: false; name: string; max: number };

export class RunCounters {
  private readonly lock = new Mutex();

  constructor(private readonly store: Store) {}

  private key(runId: string, name: string): string {
    return `calls/${runId}/${sha256Hex(name).slice(0, 24)}`;
  }

  async count(runId: string, name: string): Promise<number> {
    return (await this.store.get<number>(this.key(runId, name))) ?? 0;
  }

  /**
   * Union semantics: the call may proceed when at least one alternative is below its cap (an
   * alternative with no cap never blocks). Every counter is then incremented. `all` counters
   * (the token-wide budget) must always have room.
   */
  async take(
    runId: string,
    alternatives: CounterLimit[],
    all: CounterLimit[] = [],
  ): Promise<TakeResult> {
    return this.lock.run(async () => {
      for (const l of all) {
        if (l.max !== undefined && (await this.count(runId, l.name)) >= l.max) {
          return { ok: false, name: l.name, max: l.max };
        }
      }
      if (alternatives.length > 0) {
        let blocked: CounterLimit | undefined;
        let room = false;
        for (const l of alternatives) {
          if (l.max === undefined || (await this.count(runId, l.name)) < l.max) {
            room = true;
            break;
          }
          blocked ??= l;
        }
        if (!room && blocked) return { ok: false, name: blocked.name, max: blocked.max as number };
      }
      for (const l of [...alternatives, ...all]) {
        const k = this.key(runId, l.name);
        await this.store.put(k, ((await this.store.get<number>(k)) ?? 0) + 1);
      }
      return { ok: true };
    });
  }
}
