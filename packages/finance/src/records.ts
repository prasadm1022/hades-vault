/**
 * The append-only log: sealing a record (sequence number, time, link to the previous record,
 * hash) and verifying a chain of them. The hash covers the canonical JSON of the whole record,
 * so changing, dropping, inserting or reordering any record breaks every hash after it.
 *
 * There is no key here: someone who can rewrite the whole log and recompute every hash can forge
 * a history. Anchor `headHash` somewhere they cannot reach (the vault audit log) to close that gap.
 */
import { canonicalJson, sha256Hex } from "@hades/schemas";
import { GENESIS_HASH, type LedgerRecord, type RecordBody } from "./types";

export const HASH_VERSION = 1;

type Unsealed = Omit<LedgerRecord, "hash">;

export const recordHash = (rec: Unsealed): string =>
  sha256Hex(canonicalJson({ v: HASH_VERSION, ...rec }));

/** Strip the envelope (seq, at, prevHash, hash), leaving the typed payload. */
export function bodyOf(rec: LedgerRecord): RecordBody {
  const { seq: _seq, at: _at, prevHash: _prev, hash: _hash, ...body } = rec;
  return body as RecordBody;
}

export function sealRecord(
  head: { seq: number; hash: string },
  at: string,
  body: RecordBody,
): LedgerRecord {
  const unsealed = { seq: head.seq + 1, at, prevHash: head.hash, ...body } as Unsealed;
  return { ...unsealed, hash: recordHash(unsealed) } as LedgerRecord;
}

export type ChainCheck = { ok: true } | { ok: false; seq: number; reason: string };

/** Check sequence numbers, links and hashes of a whole log, from the genesis. */
export function verifyChain(records: readonly LedgerRecord[]): ChainCheck {
  let prev: string = GENESIS_HASH;
  let n = 0;
  for (const r of records) {
    n += 1;
    if (r.seq !== n)
      return { ok: false, seq: r.seq, reason: `expected record ${n}, found ${r.seq}` };
    if (r.prevHash !== prev) return { ok: false, seq: r.seq, reason: "chain link broken" };
    const { hash, ...rest } = r;
    if (recordHash(rest) !== hash) return { ok: false, seq: r.seq, reason: "record hash mismatch" };
    prev = hash;
  }
  return { ok: true };
}
