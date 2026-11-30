/**
 * Minimal key-value store for vaultd state (revocations, kill switch, cards, receipts, counters,
 * taint). The persistent implementation arrives with the vaultd server (HV-026) on top of the
 * vault's SQLite layer; everything here is written against this interface.
 */
export interface Store {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /** Every key starting with `prefix`, with its value, in key order. */
  list<T = unknown>(prefix: string): Promise<Array<{ key: string; value: T }>>;
}

/**
 * In-memory store. Values are deep-copied through JSON on the way in and out so callers can
 * never mutate stored state by holding a reference (and so only JSON-safe state is stored).
 */
export class MemoryStore implements Store {
  private readonly map = new Map<string, string>();

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const raw = this.map.get(key);
    return raw === undefined ? undefined : (JSON.parse(raw) as T);
  }

  async put(key: string, value: unknown): Promise<void> {
    const raw = JSON.stringify(value);
    if (raw === undefined) throw new TypeError("store: value is not JSON-serialisable");
    this.map.set(key, raw);
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }

  async list<T = unknown>(prefix: string): Promise<Array<{ key: string; value: T }>> {
    return [...this.map.keys()]
      .filter((k) => k.startsWith(prefix))
      .sort()
      .map((key) => ({ key, value: JSON.parse(this.map.get(key) as string) as T }));
  }
}

/**
 * A tiny async mutex. vaultd state transitions (consume a card, count a call) are
 * read-modify-write on the store; serialising them is what makes "single use" true.
 */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((r) => (release = r));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
