/**
 * Snapshot file: the whole append-only log as JSON, with a hash over its canonical content.
 * Import verifies the file hash, the record count, the head hash and the hash chain before the
 * engine replays and re-validates every record.
 */
import { canonicalJson, sha256Hex } from "@hades/schemas";
import { LedgerError } from "./errors";
import { verifyChain } from "./records";
import {
  GENESIS_HASH,
  type LedgerRecord,
  type LedgerSnapshot,
  SNAPSHOT_FORMAT,
  SnapshotSchema,
  describeIssues,
} from "./types";

/** Refuse snapshot files bigger than this before parsing them. */
export const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;

export const contentHashOf = (records: readonly LedgerRecord[]): string =>
  sha256Hex(canonicalJson(records));

export function buildSnapshot(records: readonly LedgerRecord[]): LedgerSnapshot {
  return {
    format: SNAPSHOT_FORMAT,
    version: 1,
    contentHash: contentHashOf(records),
    headHash: records[records.length - 1]?.hash ?? GENESIS_HASH,
    recordCount: records.length,
    records: records.slice(),
  };
}

/** Deterministic text: keys sorted (via canonical JSON), two-space indent, trailing newline. */
export function serializeSnapshot(snapshot: LedgerSnapshot): string {
  return `${JSON.stringify(JSON.parse(canonicalJson(snapshot)), null, 2)}\n`;
}

export interface ParseSnapshotOptions {
  /**
   * A head hash recorded somewhere the file's author cannot edit (for example the vault audit
   * log). When given, the snapshot must end at exactly this record.
   */
  expectedHeadHash?: string;
}

/** Parse and verify a snapshot file. Throws SNAPSHOT_INVALID or SNAPSHOT_TAMPERED. */
export function parseSnapshot(text: string, opts: ParseSnapshotOptions = {}): LedgerSnapshot {
  if (typeof text !== "string" || text.length > MAX_SNAPSHOT_BYTES) {
    throw new LedgerError("SNAPSHOT_INVALID", "snapshot is not text of a sane size");
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new LedgerError("SNAPSHOT_INVALID", "snapshot is not valid JSON");
  }
  const parsed = SnapshotSchema.safeParse(json);
  if (!parsed.success) throw new LedgerError("SNAPSHOT_INVALID", describeIssues(parsed.error));
  const snap = parsed.data;
  if (snap.recordCount !== snap.records.length) {
    throw new LedgerError("SNAPSHOT_TAMPERED", "record count does not match the records");
  }
  if (contentHashOf(snap.records) !== snap.contentHash) {
    throw new LedgerError("SNAPSHOT_TAMPERED", "content hash does not match the records");
  }
  const chain = verifyChain(snap.records);
  if (!chain.ok) {
    throw new LedgerError("SNAPSHOT_TAMPERED", `record ${chain.seq}: ${chain.reason}`);
  }
  const head = snap.records[snap.records.length - 1]?.hash ?? GENESIS_HASH;
  if (snap.headHash !== head) {
    throw new LedgerError("SNAPSHOT_TAMPERED", "head hash does not match the last record");
  }
  if (opts.expectedHeadHash !== undefined && opts.expectedHeadHash !== head) {
    throw new LedgerError("SNAPSHOT_TAMPERED", "head hash does not match the anchored hash");
  }
  return snap;
}
