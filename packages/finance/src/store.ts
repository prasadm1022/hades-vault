/**
 * Storage for the append-only log. The engine does all validation; a store only keeps records in
 * order. There is deliberately no update or delete: that is what makes the ledger append-only.
 *
 * The interface is synchronous so the engine stays simple and `node:sqlite` (also synchronous)
 * can implement it later. v0.1 ships the in-memory store only.
 */
import { LedgerError } from "./errors";
import { GENESIS_HASH, type LedgerRecord, deepFreeze } from "./types";

export interface LedgerStore {
  /** Number of records. */
  size(): number;
  /** The last record, if any. */
  last(): LedgerRecord | undefined;
  /** Every record, in order. Callers must not modify them. */
  all(): readonly LedgerRecord[];
  /** Add the next record. Must refuse anything but the next sequence number linked to the last hash. */
  append(record: LedgerRecord): void;
}

export class MemoryLedgerStore implements LedgerStore {
  readonly #records: LedgerRecord[] = [];

  /** Optionally preload records (for example from a snapshot); each is checked as it is appended. */
  constructor(records: readonly LedgerRecord[] = []) {
    for (const r of records) this.append(r);
  }

  size(): number {
    return this.#records.length;
  }

  last(): LedgerRecord | undefined {
    return this.#records[this.#records.length - 1];
  }

  all(): readonly LedgerRecord[] {
    return this.#records.slice();
  }

  append(record: LedgerRecord): void {
    const last = this.last();
    if (record.seq !== this.#records.length + 1) {
      throw new LedgerError("CORRUPT", `store expected record ${this.#records.length + 1}`);
    }
    if (record.prevHash !== (last?.hash ?? GENESIS_HASH)) {
      throw new LedgerError("CORRUPT", `record ${record.seq} does not link to the previous record`);
    }
    this.#records.push(deepFreeze(record));
  }
}
