import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { Trace, type ClockPort } from "@hades/schemas";
import { z } from "zod";
import { LearningError, fail } from "./errors";
import { TraceRecord } from "./records";
import type { LearningStore, Where } from "./store";
import { DAY_MS, addMs } from "./util";

/** Which column a ciphertext belongs to. It is bound into the ciphertext, so it cannot be moved to another row. */
export interface CipherRef {
  table: "traces";
  column: "sealed";
  rowId: string;
}

/**
 * Encrypts trace bodies at rest. The vault's `FieldCipher` (domain key `memory`) is adapted to this
 * by the CLI; this package never holds the master key. `AesGcmCipher` is a self-contained
 * implementation for callers that hand in a 32-byte key.
 */
export interface TraceCipher {
  seal(ref: CipherRef, plaintext: string): string;
  /** Throws when the text was altered or belongs to another row. */
  open(ref: CipherRef, sealed: string): string;
}

const aad = (r: CipherRef): Buffer =>
  Buffer.from(`hades-learning/v1/${r.table}.${r.column}.${r.rowId}`, "utf8");

/** AES-256-GCM with a fresh 12-byte IV per message and the row reference as associated data. */
export class AesGcmCipher implements TraceCipher {
  readonly #key: Buffer;

  /** The key is copied; it is never written anywhere by this class. */
  constructor(key: Uint8Array) {
    if (key.length !== 32) fail("invalid-input", "AesGcmCipher needs a 32-byte key");
    this.#key = Buffer.from(key);
  }

  seal(ref: CipherRef, plaintext: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.#key, iv);
    c.setAAD(aad(ref));
    const body = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
    return `v1.${Buffer.concat([iv, c.getAuthTag(), body]).toString("base64")}`;
  }

  open(ref: CipherRef, sealed: string): string {
    if (!sealed.startsWith("v1.")) throw new LearningError("unsafe", "unknown sealed format");
    const raw = Buffer.from(sealed.slice(3), "base64");
    if (raw.length < 28) throw new LearningError("unsafe", "sealed text is too short");
    try {
      const d = createDecipheriv("aes-256-gcm", this.#key, raw.subarray(0, 12));
      d.setAAD(aad(ref));
      d.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
    } catch {
      throw new LearningError("unsafe", "sealed text failed its integrity check");
    }
  }
}

/** How long traces are kept. Content that was withheld has no steps, so it can be kept longer. */
export const RetentionPolicy = z.object({
  contentDays: z.int().positive().default(90),
  taintedDays: z.int().positive().default(30),
  withheldDays: z.int().positive().default(365),
});
export type RetentionPolicy = z.infer<typeof RetentionPolicy>;

export interface ArchiveDeps {
  store: LearningStore;
  cipher: TraceCipher;
  clock: ClockPort;
  retention?: Partial<RetentionPolicy>;
}

/** Scrubbed traces, sealed at rest. Metadata is queryable in the clear; steps and arguments are not. */
export class TraceArchive {
  readonly retention: RetentionPolicy;

  constructor(private readonly deps: ArchiveDeps) {
    this.retention = RetentionPolicy.parse(deps.retention ?? {});
  }

  put(trace: Trace, opts: { contentWithheld?: boolean } = {}): TraceRecord {
    const t = Trace.parse(trace);
    const withheld = opts.contentWithheld ?? false;
    const days = withheld
      ? this.retention.withheldDays
      : t.taint.tainted
        ? this.retention.taintedDays
        : this.retention.contentDays;
    const recordedAt = this.deps.clock.now().toISOString();
    return this.deps.store.traces.put(
      TraceRecord.parse({
        id: t.id,
        runId: t.runId,
        ...(t.ticketId ? { ticketId: t.ticketId } : {}),
        employeeId: t.employeeId,
        taskType: t.taskType,
        executorKind: t.executor.kind,
        provider: t.executor.provider,
        plan: t.executor.plan,
        model: t.executor.model,
        outcome: t.outcome,
        tainted: t.taint.tainted,
        trainingAllowed: t.trainingAllowed,
        ...(t.trainingBlockReason ? { trainingBlockReason: t.trainingBlockReason } : {}),
        contentWithheld: withheld,
        costUsdMicros: t.cost.usdMicros,
        startedAt: t.startedAt,
        endedAt: t.endedAt,
        recordedAt,
        retainUntil: addMs(recordedAt, days * DAY_MS),
        sealed: this.deps.cipher.seal(
          { table: "traces", column: "sealed", rowId: t.id },
          JSON.stringify(t),
        ),
      }),
    );
  }

  record(id: string): TraceRecord | undefined {
    return this.deps.store.traces.get(id);
  }

  list(where?: Where<TraceRecord>): TraceRecord[] {
    return this.deps.store.traces.list(where);
  }

  /** The full trace. Fails closed when the body does not open, does not parse, or disagrees with its row. */
  get(id: string): Trace | undefined {
    const rec = this.deps.store.traces.get(id);
    if (!rec) return undefined;
    let trace: Trace;
    try {
      const text = this.deps.cipher.open(
        { table: "traces", column: "sealed", rowId: id },
        rec.sealed,
      );
      trace = Trace.parse(JSON.parse(text));
    } catch (e) {
      if (e instanceof LearningError) throw e;
      throw new LearningError("unsafe", `trace ${id} could not be read back`);
    }
    if (trace.id !== rec.id || trace.runId !== rec.runId || trace.employeeId !== rec.employeeId) {
      throw new LearningError("unsafe", `trace ${id} does not match its record`);
    }
    return trace;
  }

  /** Delete traces whose retention has passed. Returns how many were removed. */
  purgeExpired(): number {
    const now = this.deps.clock.now().getTime();
    let n = 0;
    this.deps.store.transaction(() => {
      for (const r of this.deps.store.traces.list()) {
        if (Date.parse(r.retainUntil) <= now && this.deps.store.traces.delete(r.id)) n++;
      }
    });
    return n;
  }
}
