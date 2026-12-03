/**
 * Hash-chained, append-only audit log.
 *
 *   hash = sha256Hex(canonicalJson({ seq, ts, actor, action, subject, data, prevHash }))
 *
 * `prevHash` of the first entry is GENESIS_HASH. seq starts at 1 and has no gaps.
 *
 * At rest, `data`, `prev_hash` and `hash` are AES-GCM sealed under the audit domain key with
 * AAD = table.column.seq. Sealing `data` is the point; sealing the hashes is needed too, because
 * a plaintext hash over low-entropy data (plus the plaintext ts/actor/action columns) would let a
 * file reader confirm guesses of the "encrypted" payload. The AAD also pins every sealed value
 * to its seq, so rows cannot be swapped or reordered. `ts`, `actor`, `action` and `subject` stay
 * plaintext columns. The chain is therefore verifiable only while the vault is unlocked.
 *
 * Tamper evidence, beyond the chain itself:
 * - a signed head record (ed25519, key derived from the audit key) is rewritten on every append,
 *   so truncating or rolling back the tail of the log without also forging the head is caught;
 * - a signed checkpoint is kept every `checkpointEvery` entries, so truncation below one is caught.
 * An attacker who can rewrite the whole database file can restore an older consistent snapshot;
 * that is only detectable against an anchor held elsewhere (`verifyChain({ anchor })`,
 * `latestAnchor()`).
 */
import { AuditEntry, GENESIS_HASH, canonicalJson, sha256Hex, type AuditPort } from "@hades/schemas";
import { ed25519FromSeed, ed25519Sign, ed25519Verify, type Ed25519KeyPair } from "./crypto";
import type { Db, Migration } from "./db";
import { VaultError } from "./errors";
import { FieldCipher } from "./fields";
import type { KeyRing } from "./keystore";
import { AsyncMutex } from "./mutex";

export const AUDIT_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "audit-log",
    up: `
      CREATE TABLE audit (
        seq INTEGER PRIMARY KEY,
        ts TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        subject TEXT,
        data BLOB NOT NULL,
        prev_hash BLOB NOT NULL,
        hash BLOB NOT NULL
      ) STRICT;
      CREATE TABLE audit_checkpoints (
        seq INTEGER PRIMARY KEY,
        ts TEXT NOT NULL,
        hash BLOB NOT NULL,
        sig BLOB NOT NULL
      ) STRICT;
      CREATE TABLE audit_head (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        seq INTEGER NOT NULL,
        ts TEXT NOT NULL,
        hash BLOB NOT NULL,
        sig BLOB NOT NULL
      ) STRICT;
      -- Guard rails against bugs in code that shares the connection. NOT a security boundary:
      -- someone with the file can drop them, which is why the chain and signatures exist.
      CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN
        SELECT RAISE(ABORT, 'audit log is append-only');
      END;
      CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit BEGIN
        SELECT RAISE(ABORT, 'audit log is append-only');
      END;
      CREATE TRIGGER audit_checkpoints_no_update BEFORE UPDATE ON audit_checkpoints BEGIN
        SELECT RAISE(ABORT, 'audit log is append-only');
      END;
      CREATE TRIGGER audit_checkpoints_no_delete BEFORE DELETE ON audit_checkpoints BEGIN
        SELECT RAISE(ABORT, 'audit log is append-only');
      END;
    `,
  },
  {
    version: 2,
    name: "audit-subject-index",
    // `newestForSubject` finds one subject's newest entries of a few actions without scanning the
    // log. Action is in the index because a busy subject has far more of other actions (every
    // secret resolve is one) than of the ones asked for. Both columns are plaintext already.
    up: "CREATE INDEX audit_subject_action_seq ON audit (subject, action, seq)",
  },
];

export const DEFAULT_CHECKPOINT_EVERY = 100;
const MAX_DATA_BYTES = 64 * 1024;
const MAX_LOOKUP_ACTIONS = 16;
const LOOKUP_PAGE = 64;

/**
 * The statement `AuditLog.newestForSubject` runs for `n` actions. Exported (not from the package
 * index) so a test can ask SQLite for its plan and fail if the lookup ever turns into a scan.
 */
export const subjectLookupSql = (n: number): string =>
  `SELECT seq, action, data FROM audit WHERE subject = ? AND action IN (${Array.from({ length: n }, () => "?").join(", ")}) AND seq < ? ORDER BY seq DESC LIMIT ${LOOKUP_PAGE}`;

export type VerifyResult =
  | { ok: true; entries: number; checkpoints: number; head?: { seq: number; hash: string } }
  | { ok: false; brokenAt: number; reason: string };

export interface AuditAnchor {
  seq: number;
  hash: string;
}

export interface AuditInput {
  actor: string;
  action: string;
  subject?: string;
  data?: Record<string, unknown>;
}

export interface AuditLogOptions {
  db: Db;
  keys: KeyRing;
  checkpointEvery?: number;
  now?: () => Date;
  /** Applied to `data` and `subject` before hashing (the vault wires the scrubber here). */
  sanitize?: (value: unknown) => unknown;
}

interface Row {
  seq: number;
  ts: string;
  actor: string;
  action: string;
  subject: string | null;
  data: Uint8Array;
  prev_hash: Uint8Array;
  hash: Uint8Array;
}

const entryHash = (e: {
  seq: number;
  ts: string;
  actor: string;
  action: string;
  subject?: string | undefined;
  data: Record<string, unknown>;
  prevHash: string;
}): string =>
  sha256Hex(
    canonicalJson({
      seq: e.seq,
      ts: e.ts,
      actor: e.actor,
      action: e.action,
      subject: e.subject,
      data: e.data,
      prevHash: e.prevHash,
    }),
  );

export class AuditLog implements AuditPort {
  readonly #db: Db;
  readonly #keys: KeyRing;
  readonly #fields: FieldCipher;
  readonly #every: number;
  readonly #now: () => Date;
  readonly #sanitize: ((value: unknown) => unknown) | undefined;
  readonly #mutex = new AsyncMutex();
  #pair: Ed25519KeyPair | undefined;

  constructor(opts: AuditLogOptions) {
    this.#db = opts.db;
    this.#keys = opts.keys;
    this.#every = opts.checkpointEvery ?? DEFAULT_CHECKPOINT_EVERY;
    if (!Number.isInteger(this.#every) || this.#every < 1) {
      throw new VaultError("INVALID", "checkpointEvery must be a positive integer");
    }
    this.#now = opts.now ?? (() => new Date());
    this.#sanitize = opts.sanitize;
    this.#fields = new FieldCipher(opts.keys, "audit");
    opts.db.migrate("audit", AUDIT_MIGRATIONS);
  }

  /** Drops the cached signing key. Called by `Vault.lock()`. */
  lock(): void {
    this.#pair = undefined;
  }

  #signer(): Ed25519KeyPair {
    const seed = this.#keys.key("audit", "checkpoint"); // Throws LOCKED once the ring is locked.
    this.#pair ??= ed25519FromSeed(seed);
    return this.#pair;
  }

  /** The ed25519 public key (raw, 32 bytes) that checkpoint and head signatures verify against. */
  checkpointPublicKey(): Buffer {
    return this.#signer().publicKey;
  }

  #seal(column: "data" | "hash" | "prev_hash", seq: number, text: string): Buffer {
    return this.#fields.encrypt({ table: "audit", column, rowId: seq }, text);
  }

  #open(column: "data" | "hash" | "prev_hash", seq: number, ct: Uint8Array): string {
    return this.#fields.decryptString({ table: "audit", column, rowId: seq }, ct);
  }

  #sign(kind: "head" | "checkpoint", seq: number, hash: string): Buffer {
    return ed25519Sign(this.#signer().privateKey, canonicalJson({ kind, seq, hash }));
  }

  #checkSig(kind: "head" | "checkpoint", seq: number, hash: string, sig: Uint8Array): boolean {
    return ed25519Verify(this.#signer().publicKey, canonicalJson({ kind, seq, hash }), sig);
  }

  /** Serialised append: callers queue on the mutex, the write itself is BEGIN IMMEDIATE. */
  append(input: AuditInput): Promise<AuditEntry> {
    return this.#mutex.run(() => this.appendSync(input));
  }

  /**
   * Synchronous append, for code that must make a change and its audit entry atomic by calling
   * this inside its own `db.transaction`. Joins the surrounding transaction (savepoint) or
   * starts one.
   */
  appendSync(input: AuditInput): AuditEntry {
    const actor = this.#text(input.actor, "actor", 256);
    const action = this.#text(input.action, "action", 256);
    const subject = input.subject === undefined ? undefined : this.#subject(input.subject);
    const raw = input.data ?? {};
    const data = (this.#sanitize ? this.#sanitize(raw) : raw) as Record<string, unknown>;
    const dataJson = canonicalJson(data); // Rejects bigint, NaN, cycles and the like.
    if (Buffer.byteLength(dataJson) > MAX_DATA_BYTES) {
      throw new VaultError("INVALID", "audit data is too large");
    }
    return this.#db.transaction(() => {
      const last = this.#db.get<{ seq: number; hash: Uint8Array }>(
        "SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1",
      );
      const seq = last ? Number(last.seq) + 1 : 1;
      const prevHash = last ? this.#open("hash", Number(last.seq), last.hash) : GENESIS_HASH;
      const ts = this.#now().toISOString();
      const hash = entryHash({ seq, ts, actor, action, subject, data, prevHash });
      this.#db.run(
        "INSERT INTO audit (seq, ts, actor, action, subject, data, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        seq,
        ts,
        actor,
        action,
        subject ?? null,
        this.#seal("data", seq, dataJson),
        this.#seal("prev_hash", seq, prevHash),
        this.#seal("hash", seq, hash),
      );
      this.#db.run(
        "INSERT OR REPLACE INTO audit_head (id, seq, ts, hash, sig) VALUES (1, ?, ?, ?, ?)",
        seq,
        ts,
        this.#sealMeta("head", seq, hash),
        this.#sign("head", seq, hash),
      );
      if (seq % this.#every === 0) {
        this.#db.run(
          "INSERT INTO audit_checkpoints (seq, ts, hash, sig) VALUES (?, ?, ?, ?)",
          seq,
          ts,
          this.#sealMeta("checkpoint", seq, hash),
          this.#sign("checkpoint", seq, hash),
        );
      }
      return AuditEntry.parse({ seq, ts, actor, action, subject, data, prevHash, hash });
    });
  }

  // Head and checkpoint hashes are sealed too (same reason as entry hashes).
  #sealMeta(kind: "head" | "checkpoint", seq: number, hash: string): Buffer {
    return this.#fields.encrypt(
      { table: kind === "head" ? "audit_head" : "audit_checkpoints", column: "hash", rowId: seq },
      hash,
    );
  }

  #openMeta(kind: "head" | "checkpoint", seq: number, ct: Uint8Array): string {
    return this.#fields.decryptString(
      { table: kind === "head" ? "audit_head" : "audit_checkpoints", column: "hash", rowId: seq },
      ct,
    );
  }

  #text(v: string, what: string, max: number): string {
    if (typeof v !== "string" || v.length === 0 || v.length > max) {
      throw new VaultError("INVALID", `audit ${what} must be a string of 1..${max} characters`);
    }
    return v;
  }

  /** The subject as stored: validated, then sanitised. Append and lookup both use it. */
  #subject(raw: string): string {
    const s = this.#text(raw, "subject", 512);
    return this.#sanitize ? (this.#sanitize(s) as string) : s;
  }

  #toEntry(row: Row): AuditEntry {
    const seq = Number(row.seq);
    const data = JSON.parse(this.#open("data", seq, row.data)) as Record<string, unknown>;
    const prevHash = this.#open("prev_hash", seq, row.prev_hash);
    const hash = this.#open("hash", seq, row.hash);
    return AuditEntry.parse({
      seq,
      ts: row.ts,
      actor: row.actor,
      action: row.action,
      subject: row.subject ?? undefined,
      data,
      prevHash,
      hash,
    });
  }

  count(): number {
    return Number(this.#db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit")?.n ?? 0);
  }

  get(seq: number): AuditEntry | undefined {
    const row = this.#db.get<Row & Record<string, unknown>>(
      "SELECT * FROM audit WHERE seq = ?",
      seq,
    );
    return row ? this.#toEntry(row as Row) : undefined;
  }

  /** Entries in seq order, decrypted. Throws INTEGRITY if any row fails authentication. */
  list(opts: { afterSeq?: number; limit?: number } = {}): AuditEntry[] {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 10_000);
    const rows = this.#db.all<Row & Record<string, unknown>>(
      "SELECT * FROM audit WHERE seq > ? ORDER BY seq LIMIT ?",
      opts.afterSeq ?? 0,
      limit,
    );
    return rows.map((r) => this.#toEntry(r as Row));
  }

  /**
   * Walks one subject's entries of the given actions, newest first, and returns the first value
   * `pick` makes of one (only `data` is decrypted). It uses the (subject, action, seq) index, so it
   * costs a few index probes however long the log is. `subject` goes through the same sanitiser as
   * `append`, so a subject the scrubber rewrote is looked up as it was stored; a rewritten subject
   * can be shared by unrelated things, which is why `pick` must check `data` for what it needs.
   *
   * NOT a chain check: `verifyChain` is the full scan. This trusts the `subject`, `action` and
   * `seq` columns it reads (an attacker with the file can edit them; the chain then breaks) and
   * only requires each `data` it opens to authenticate. Use it as a tripwire for a caller that
   * cross-checks its own state against the log, never as proof the log is intact.
   */
  newestForSubject<T>(
    subject: string,
    actions: readonly string[],
    pick: (entry: { seq: number; action: string; data: Record<string, unknown> }) => T | undefined,
  ): T | undefined {
    if (actions.length === 0 || actions.length > MAX_LOOKUP_ACTIONS) {
      throw new VaultError("INVALID", `lookup needs 1..${MAX_LOOKUP_ACTIONS} actions`);
    }
    const stored = this.#subject(subject);
    const sql = subjectLookupSql(actions.length);
    let before = Number.MAX_SAFE_INTEGER;
    for (;;) {
      const rows = this.#db.all<{ seq: number; action: string; data: Uint8Array }>(
        sql,
        stored,
        ...actions,
        before,
      );
      for (const r of rows) {
        const seq = Number(r.seq);
        const parsed: unknown = JSON.parse(this.#open("data", seq, r.data));
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const hit = pick({ seq, action: r.action, data: parsed as Record<string, unknown> });
          if (hit !== undefined) return hit;
        }
        before = seq;
      }
      if (rows.length < LOOKUP_PAGE) return undefined;
    }
  }

  /** The newest entry's seq and hash, to pin outside the vault directory. */
  latestAnchor(): AuditAnchor | undefined {
    const last = this.#db.get<{ seq: number; hash: Uint8Array }>(
      "SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1",
    );
    return last
      ? { seq: Number(last.seq), hash: this.#open("hash", Number(last.seq), last.hash) }
      : undefined;
  }

  /**
   * Walks the whole log. Detects edited, deleted, inserted and reordered entries, a forged or
   * missing head, tampered checkpoints, and truncation below the head or any checkpoint (or
   * below an `anchor` you pinned elsewhere).
   */
  verifyChain(opts: { anchor?: AuditAnchor } = {}): VerifyResult {
    const fail = (brokenAt: number, reason: string): VerifyResult => ({
      ok: false,
      brokenAt,
      reason,
    });
    const checkpoints = this.#db.all<{ seq: number; hash: Uint8Array; sig: Uint8Array }>(
      "SELECT seq, hash, sig FROM audit_checkpoints ORDER BY seq",
    );
    const watch = new Set<number>(checkpoints.map((c) => Number(c.seq)));
    if (opts.anchor) watch.add(opts.anchor.seq);
    const hashAt = new Map<number, string>();

    let expect = 1;
    let prev = GENESIS_HASH;
    let after = 0;
    for (;;) {
      const rows = this.#db.all<Row & Record<string, unknown>>(
        "SELECT * FROM audit WHERE seq > ? ORDER BY seq LIMIT 500",
        after,
      );
      if (rows.length === 0) break;
      for (const r of rows as Row[]) {
        const seq = Number(r.seq);
        if (seq !== expect) return fail(expect, `entry ${expect} is missing`);
        let entry: AuditEntry;
        try {
          entry = this.#toEntry(r);
        } catch (e) {
          if (e instanceof VaultError && e.code === "LOCKED") throw e;
          return fail(seq, "entry failed authentication (edited, moved or corrupted)");
        }
        if (entry.prevHash !== prev) return fail(seq, "entry does not link to the previous hash");
        if (entryHash(entry) !== entry.hash)
          return fail(seq, "entry content does not match its hash");
        prev = entry.hash;
        if (watch.has(seq)) hashAt.set(seq, entry.hash);
        expect++;
        after = seq;
      }
    }
    const lastSeq = expect - 1;

    for (const c of checkpoints) {
      const seq = Number(c.seq);
      if (seq > lastSeq) return fail(lastSeq + 1, `log is truncated below checkpoint ${seq}`);
      let hash: string;
      try {
        hash = this.#openMeta("checkpoint", seq, c.hash);
      } catch {
        return fail(seq, `checkpoint ${seq} failed authentication`);
      }
      if (!this.#checkSig("checkpoint", seq, hash, c.sig)) {
        return fail(seq, `checkpoint ${seq} signature is invalid`);
      }
      if (hashAt.get(seq) !== hash) return fail(seq, `checkpoint ${seq} does not match the log`);
    }

    const head = this.#db.get<{ seq: number; hash: Uint8Array; sig: Uint8Array }>(
      "SELECT seq, hash, sig FROM audit_head WHERE id = 1",
    );
    let headInfo: { seq: number; hash: string } | undefined;
    if (!head) {
      if (lastSeq > 0) return fail(lastSeq, "head record is missing");
    } else {
      const hseq = Number(head.seq);
      let hhash: string;
      try {
        hhash = this.#openMeta("head", hseq, head.hash);
      } catch {
        return fail(lastSeq, "head record failed authentication");
      }
      if (!this.#checkSig("head", hseq, hhash, head.sig)) {
        return fail(lastSeq, "head record signature is invalid");
      }
      if (hseq > lastSeq) return fail(lastSeq + 1, `log is truncated: head says ${hseq} entries`);
      if (hseq < lastSeq) return fail(hseq + 1, "entries exist beyond the signed head");
      if (hhash !== prev) return fail(lastSeq, "head does not match the last entry");
      headInfo = { seq: hseq, hash: hhash };
    }

    if (opts.anchor) {
      if (opts.anchor.seq > lastSeq) {
        return fail(lastSeq + 1, `log is truncated below the pinned anchor ${opts.anchor.seq}`);
      }
      if (hashAt.get(opts.anchor.seq) !== opts.anchor.hash) {
        return fail(opts.anchor.seq, "log does not match the pinned anchor");
      }
    }
    return {
      ok: true,
      entries: lastSeq,
      checkpoints: checkpoints.length,
      ...(headInfo ? { head: headInfo } : {}),
    };
  }

  /** One JSON object per line (decrypted entries, in order), newline-terminated. */
  exportJsonl(): string {
    let out = "";
    let after = 0;
    for (;;) {
      const batch = this.list({ afterSeq: after, limit: 500 });
      if (batch.length === 0) break;
      for (const e of batch) {
        out += `${JSON.stringify(e)}\n`;
        after = e.seq;
      }
    }
    return out;
  }
}

/**
 * Verifies an exported JSONL file on its own (no keys needed): schema, contiguous seq from 1,
 * hash links and recomputed hashes. Signatures are not covered by the export; use
 * `AuditLog.verifyChain` on the live vault for those.
 */
export function verifyAuditJsonl(text: string, opts: { anchor?: AuditAnchor } = {}): VerifyResult {
  let prev = GENESIS_HASH;
  let expect = 1;
  let anchorOk = opts.anchor === undefined;
  for (const line of text.split("\n")) {
    if (line === "") continue;
    let entry: AuditEntry;
    try {
      entry = AuditEntry.parse(JSON.parse(line));
    } catch {
      return { ok: false, brokenAt: expect, reason: "line is not a valid audit entry" };
    }
    if (entry.seq !== expect)
      return { ok: false, brokenAt: expect, reason: `entry ${expect} is missing` };
    if (entry.prevHash !== prev) {
      return { ok: false, brokenAt: expect, reason: "entry does not link to the previous hash" };
    }
    if (entryHash(entry) !== entry.hash) {
      return { ok: false, brokenAt: expect, reason: "entry content does not match its hash" };
    }
    if (opts.anchor && entry.seq === opts.anchor.seq) anchorOk = entry.hash === opts.anchor.hash;
    prev = entry.hash;
    expect++;
  }
  if (!anchorOk)
    return {
      ok: false,
      brokenAt: opts.anchor!.seq,
      reason: "log does not match the pinned anchor",
    };
  if (opts.anchor && opts.anchor.seq >= expect) {
    return { ok: false, brokenAt: expect, reason: "log is truncated below the pinned anchor" };
  }
  return { ok: true, entries: expect - 1, checkpoints: 0 };
}
