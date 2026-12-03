/**
 * The learning plane, as the CLI wires it (what `packages/learning/README.md` says the CLI must
 * do): a SQLite store in the home, the vault's scrubber in front of everything stored, trace
 * bodies sealed with a cipher over the vault's `memory` field key, the provider-terms gate in
 * front of every recording, vaultd's audit port for what was kept or dropped, and org's retro
 * lessons going to the lesson book.
 *
 * Where the key comes from. The vault's keys only exist while the vault is unlocked, and vaultd
 * has no route that hands one out, so sealing needs the passphrase in this process, for the length
 * of one run. That is why recording is a switch a person turns on (`hades learn on`) and why a
 * run with no terminal and no `--passphrase-stdin` is not recorded: the alternative would be a
 * key lying next to the data. What the process keeps is one purpose key (see `unlockTraceKey`),
 * zeroed when the run ends.
 *
 * What is never here: a signing key, a promotion, an approval. This file builds no
 * `PromotionLadder`; moving a candidate skill up is the security lead's signature plus a card a
 * person approved, and no agent or CLI process holds that key.
 */
import { chmodSync, existsSync } from "node:fs";
import type { TeacherRunRecord } from "@hades/adapters";
import {
  DEFAULT_TERMS,
  LearningError,
  LessonBook,
  TraceArchive,
  TraceRecorder,
  openSqliteStore,
  scrubDeep,
  type CipherRef,
  type SqliteLearningStore,
  type TermsTable,
  type TraceCipher,
} from "@hades/learning";
import type { LessonSink } from "@hades/org";
import type { RunEventSink } from "@hades/runtime";
import { Trace, newId, type AuditPort, type RunResult } from "@hades/schemas";
import {
  FieldCipher,
  KeyRing,
  PassphraseWrapper,
  readKeystore,
  scrub,
  type unsafeTestKdfParams,
} from "@hades/vault";
import { flag, type Invocation } from "./command";
import { passphraseFor } from "./cmd/init";
import type { HadesConfig, Paths } from "./config";
import { CliError, ExitCode } from "./exit";

const SEALED = "vf1.";

/** `TraceCipher` over the vault's `FieldCipher`: the row a body belongs to is part of what is authenticated. */
export class FieldTraceCipher implements TraceCipher {
  constructor(private readonly fields: FieldCipher) {}

  seal(ref: CipherRef, plaintext: string): string {
    return `${SEALED}${this.fields.encrypt(ref, plaintext).toString("base64")}`;
  }

  open(ref: CipherRef, sealed: string): string {
    if (!sealed.startsWith(SEALED)) throw new LearningError("unsafe", "unknown sealed format");
    try {
      return this.fields.decryptString(ref, Buffer.from(sealed.slice(SEALED.length), "base64"));
    } catch {
      throw new LearningError("unsafe", "sealed text failed its integrity check");
    }
  }
}

export interface TraceKey {
  cipher: TraceCipher;
  /** Zeroes the key material. The cipher throws afterwards. */
  lock(): void;
}

/** The purpose key learning's traces are sealed with: one label under the vault's `memory` domain. */
const TRACE_PURPOSE = "learning-traces";

/**
 * Unlocks the vault's keystore with the passphrase and returns a cipher over the vault's
 * `FieldCipher` (domain `memory`). The agent loop runs in this same process, so what is kept here
 * is the least that works: the master key is used once, to derive the `memory/learning-traces`
 * purpose key, and is zeroed; the cipher then runs on a key ring whose only root is that one
 * purpose key. The process never holds the master key, a secret's key or the audit key while a
 * run is going, and what leaks if it is compromised is the ability to read learning traces.
 *
 * Only the keystore file is read: the vault database is not opened and nothing is written to it,
 * so this cannot disturb the audit chain vaultd is appending to. A wrong passphrase is the
 * vault's `UNLOCK_FAILED` (exit 5) and opens nothing.
 */
export async function unlockTraceKey(
  cfg: Pick<HadesConfig, "vaultDir">,
  passphrase: string,
  testKdf?: typeof unsafeTestKdfParams,
): Promise<TraceKey> {
  const ks = readKeystore(cfg.vaultDir);
  const record = ks.wrappers.find((w) => w.kind === "passphrase");
  if (!record) throw new CliError(ExitCode.denied, "wrong passphrase, or the keystore is damaged");
  const wrapper = new PassphraseWrapper(
    passphrase,
    testKdf ? { params: testKdf, unsafeTestKdf: testKdf } : {},
  );
  const master = await wrapper.unwrap(record, { vaultId: ks.vaultId });
  const full = new KeyRing(master, ks.vaultId); // keeps its own copy
  master.fill(0);
  let purpose: Buffer;
  try {
    purpose = Buffer.from(full.key("memory", TRACE_PURPOSE)); // a copy: the ring's own is zeroed below
  } finally {
    full.zeroize();
  }
  const keys = new KeyRing(purpose, ks.vaultId);
  purpose.fill(0);
  return {
    cipher: new FieldTraceCipher(new FieldCipher(keys, "memory")),
    lock: () => keys.zeroize(),
  };
}

export interface Learning {
  store: SqliteLearningStore;
  archive: TraceArchive;
  /** Normal runs: the agent loop's events, turned into scrubbed, sealed traces. */
  sink: RunEventSink;
  /** org's retro lessons: screened, capped at three a run, held when the run was tainted. */
  lessons: LessonSink;
  /** A run a coding agent's CLI did, handed over only after the terms gate allowed it. */
  recordTeacherRun(record: TeacherRunRecord): Promise<void>;
  /** Traces in the store now. */
  count(): number;
  /** Waits for the audit entries, closes the store and zeroes the key. */
  close(): Promise<void>;
}

const OUTCOME: Record<RunResult["outcome"], Trace["outcome"]> = {
  success: "success",
  failure: "failure",
  aborted: "aborted",
  "needs-approval": "partial",
  "budget-exceeded": "partial",
};

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function openLearning(o: {
  paths: Pick<Paths, "learningDb">;
  cfg: Pick<HadesConfig, "model">;
  key: TraceKey;
  audit: AuditPort;
  terms: TermsTable;
  now: () => Date;
}): Learning {
  const fresh = !existsSync(o.paths.learningDb);
  const store = openSqliteStore(o.paths.learningDb);
  if (fresh) {
    try {
      chmodSync(o.paths.learningDb, 0o600); // the home is 0700 already; the file says it too
    } catch {
      // best effort: a file system with no modes
    }
  }
  const clock = { now: o.now };
  const ids = { next: (prefix: string) => newId(prefix, o.now()) };
  const vaultScrub = (text: string): string => scrub(text);
  const archive = new TraceArchive({ store, cipher: o.key.cipher, clock });
  const recorder = new TraceRecorder({
    archive,
    scrub: vaultScrub,
    clock,
    ids,
    terms: o.terms,
    // The company's own key is a pay-per-token API key; a row for it is counsel's to add.
    plans: { [o.cfg.model.provider]: "api" },
    audit: o.audit,
  });
  const book = new LessonBook({ store, clock, ids, scrub: vaultScrub, audit: o.audit });
  const audit = (
    action: string,
    subject: string,
    data: Record<string, unknown>,
  ): Promise<unknown> =>
    o.audit.append({ actor: "learning", action, subject, data }).catch(() => undefined);

  async function recordTeacherRun(rec: TeacherRunRecord): Promise<void> {
    // The runner asked the gate already. Asked again: whatever calls this, a blocked provider's
    // content is never stored.
    const gate = o.terms.canRecord(rec.executor);
    if (!gate.allowed) {
      await audit("learning.trace.dropped", rec.runId, { reason: clip(gate.reason, 200) });
      return;
    }
    const steps = [
      {
        type: "note" as const,
        summary: `task (${rec.executor.provider}/${rec.executor.plan}, ${rec.turns} turn(s)): ${clip(rec.prompt.task, 500)}`,
        tainted: false,
        at: rec.startedAt,
      },
      {
        type: "model" as const,
        summary: `answer: ${clip(rec.output, 1000)}`,
        tainted: rec.taint.tainted,
        at: rec.endedAt,
      },
    ].map((s, index) => ({ ...s, index }));
    const draft = scrubDeep(
      {
        schemaVersion: 1,
        id: ids.next("trace"),
        runId: rec.runId,
        ...(rec.ticketId ? { ticketId: rec.ticketId } : {}),
        employeeId: rec.employeeId,
        taskType: rec.taskType,
        executor: rec.executor,
        steps,
        outcome: OUTCOME[rec.outcome],
        cost: {
          inputTokens: rec.usage.inputTokens,
          outputTokens: rec.usage.outputTokens,
          usdMicros: Math.round(rec.costUsdMicros),
        },
        taint: rec.taint,
        trainingAllowed: !rec.taint.tainted,
        ...(rec.taint.tainted
          ? {
              trainingBlockReason: `run read content from outside the trust boundary (${rec.taint.sources.join(", ") || "unknown source"})`,
            }
          : {}),
        scrubbed: true,
        startedAt: rec.startedAt,
        endedAt: rec.endedAt,
      },
      vaultScrub,
    );
    const trace = Trace.parse(draft);
    // As the recorder does: scrubbing the finished document must change nothing.
    const json = JSON.stringify(trace);
    if (vaultScrub(json) !== json) {
      await audit("learning.trace.dropped", rec.runId, {
        reason: "the scrubber still found something to redact in the finished trace",
      });
      return;
    }
    const kept = archive.put(trace);
    await audit("learning.trace.recorded", rec.runId, {
      traceId: kept.id,
      taskType: trace.taskType,
      outcome: trace.outcome,
      trainingAllowed: trace.trainingAllowed,
      contentWithheld: false,
      teacher: `${rec.executor.provider}/${rec.executor.plan}`,
    });
  }

  return {
    store,
    archive,
    sink: recorder,
    lessons: book,
    recordTeacherRun,
    count: () => store.traces.list().length,
    async close() {
      try {
        await recorder.flush();
      } finally {
        store.close();
        o.key.lock();
      }
    },
  };
}

/**
 * For `run`: opens the learning plane when a person turned recording on and the passphrase is
 * there to seal with. Anything less is said out loud and the run goes ahead unrecorded; a wrong
 * passphrase stops the run before it starts.
 */
export async function startLearning(
  inv: Invocation,
  cfg: HadesConfig,
  audit: AuditPort,
  progress: (line: string) => void,
): Promise<Learning | undefined> {
  if (!cfg.learning.record) return undefined;
  const { ctx } = inv;
  if (!flag(inv, "passphrase-stdin") && !ctx.io.interactive) {
    progress(
      "learning is on, but there is no terminal to ask for the vault passphrase (or --passphrase-stdin): this run is not recorded",
    );
    return undefined;
  }
  const passphrase = await passphraseFor(inv, {
    confirm: false,
    prompt: "Vault passphrase (seals this run's trace for learning): ",
  });
  const key = await unlockTraceKey(cfg, passphrase, ctx.testKdf);
  try {
    return openLearning({
      paths: inv.paths,
      cfg,
      key,
      audit,
      terms: ctx.terms ?? DEFAULT_TERMS,
      now: ctx.now,
    });
  } catch (e) {
    key.lock();
    throw e;
  }
}
