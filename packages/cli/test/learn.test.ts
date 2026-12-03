/**
 * The learning plane in the CLI: runs recorded into a store in the home, sealed with a cipher over
 * the vault's field key, behind the provider-terms gate, and `hades learn status` over what they
 * left. Offline: vaultd runs in this process, the stage model is a script and the coding-agent CLIs
 * are the adapters' fake fixtures. This shows the wiring and the gate; it says nothing about what a
 * real model would learn.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_TERMS,
  LearningError,
  TermsTable,
  TraceArchive,
  openSqliteStore,
} from "@hades/learning";
import { SqliteOrgStore } from "@hades/org";
import {
  FieldCipher,
  KeyRing,
  PassphraseWrapper,
  readKeystore,
  unsafeTestKdfParams,
} from "@hades/vault";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installFakeClis } from "../../adapters/test/teacher-helpers";
import { ExitCode, HadesConfig, type CliContext } from "../src";
import type { LearnStatus } from "../src/cmd/learn";
import { unlockTraceKey } from "../src/learning";
import { marketingPacksRoot, marketingProvider, openMarketingTicket } from "./pack-helpers";
import {
  FIXED_NOW,
  PASS,
  hades,
  initHome,
  makeHome,
  startInProcessDaemon,
  type Daemon,
  type Home,
} from "./helpers";

let h: Home;
let d: Daemon;
let scratch: string;
let base: Partial<CliContext>;
beforeEach(async () => {
  h = makeHome();
  scratch = mkdtempSync(join(tmpdir(), "hades-learn-"));
  base = { packsRoot: marketingPacksRoot(scratch) };
  await initHome(h);
  d = await startInProcessDaemon(h, config().vaultDir);
});
afterEach(async () => {
  await d.stop();
  h.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

const config = (): HadesConfig =>
  HadesConfig.parse(JSON.parse(readFileSync(h.paths.config, "utf8")));
const person = (...secrets: string[]) => ({ interactive: true, secrets });
const learnOn = () => hades(h.home, ["learn", "on", "--json"], { io: person(PASS) });
const status = async () => {
  const r = await hades(h.home, ["learn", "status", "--json"]);
  expect(r.code, r.out + r.err).toBe(0);
  return r.json().result as unknown as LearnStatus;
};

/** The terms table with a row that approves the test's stand-in model, as counsel's row would a real one. */
const approvesTheStandIn = new TermsTable([
  ...DEFAULT_TERMS.list(),
  {
    provider: "scripted",
    plan: "unknown",
    kind: "open-weight",
    automationAllowed: "yes",
    distillationAllowed: "unknown",
    counselApproved: false,
    allowedByDefault: true,
    sourceUrl: "https://example.test/terms",
    asOf: "2026-11-30",
    notes: "the test's stand-in model",
  },
]);

const modelCtx = (over: Partial<CliContext> = {}): Partial<CliContext> => ({
  ...base,
  makeProvider: marketingProvider({ systems: [], tasks: [] }),
  makeTools: () => [],
  ...over,
});

/** Everything the learning store (and its write-ahead log) holds on disk, as text. */
const rawStore = (): string =>
  ["", "-wal", "-shm"]
    .map((sfx) => h.paths.learningDb + sfx)
    .filter((f) => existsSync(f))
    .map((f) => readFileSync(f).toString("latin1"))
    .join("\n");

/** The store opened the way the CLI opens it: the vault's passphrase makes the cipher. */
async function archive() {
  const key = await unlockTraceKey(config(), PASS, unsafeTestKdfParams);
  const store = openSqliteStore(h.paths.learningDb);
  return {
    store,
    key,
    archive: new TraceArchive({ store, cipher: key.cipher, clock: { now: () => FIXED_NOW } }),
    close: () => {
      store.close();
      key.lock();
    },
  };
}

function orgStore<T>(fn: (s: SqliteOrgStore) => T): T {
  const s = new SqliteOrgStore(h.paths.orgDb);
  try {
    return fn(s);
  } finally {
    s.close();
  }
}

describe("hades learn on and off", () => {
  it("is off until a person turns it on, and a run then keeps nothing", async () => {
    const before = await status();
    expect(before).toMatchObject({ recording: false, store: false });
    expect(before.traces.total).toBe(0);
    expect((await hades(h.home, ["learn"])).out).toContain("recording: off (hades learn on)");

    const ticket = await openMarketingTicket(h, base);
    const r = await hades(h.home, ["run", ticket, "--json"], { ctx: modelCtx() });
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.json().result?.learning).toMatchObject({ on: false, traces: 0 });
    expect(existsSync(h.paths.learningDb)).toBe(false);
  });

  it("needs the vault passphrase to turn on, and changes only the switch", async () => {
    // no terminal and no stdin: there is no way to ask
    const none = await hades(h.home, ["learn", "on"]);
    expect(none.code).toBe(ExitCode.usage);
    // a wrong passphrase opens nothing, changes nothing and is never echoed
    const wrong = await hades(h.home, ["learn", "on", "--json"], {
      io: person("not the passphrase"),
    });
    expect(wrong.code).toBe(ExitCode.denied);
    expect(wrong.out + wrong.err).not.toContain("not the passphrase");
    expect(config().learning).toEqual({ record: false });
    expect(existsSync(h.paths.learningDb)).toBe(false);

    const on = await learnOn();
    expect(on.code, on.out + on.err).toBe(0);
    expect(on.json().result).toMatchObject({ recording: true, changed: true, audited: true });
    expect(config().learning).toEqual({ record: true });
    // the config holds the switch and nothing else; both files are private
    expect(statSync(h.paths.config).mode & 0o777).toBe(0o600);
    expect(statSync(h.paths.learningDb).mode & 0o777).toBe(0o600);
    expect(readFileSync(h.paths.config, "utf8")).not.toContain(PASS);
    expect(
      (
        await hades(h.home, ["learn", "on", "--passphrase-stdin", "--json"], {
          io: { stdin: [PASS] },
        })
      ).json().result,
    ).toMatchObject({ changed: false });
    expect((await status()).recording).toBe(true);
    // vaultd namespaces what a runtime client writes (`runtime.…`), so a client cannot pose as vaultd
    expect(
      d.vault.audit.list({ limit: 1000 }).some((e) => e.action.endsWith("learning.recording-on")),
    ).toBe(true);

    // turning it off needs no proof, even with no terminal
    const off = await hades(h.home, ["learn", "off", "--json"]);
    expect(off.json().result).toMatchObject({ recording: false, changed: true });
    expect(config().learning).toEqual({ record: false });
    expect(existsSync(h.paths.learningDb)).toBe(true); // what was recorded is kept, sealed
  });

  it("has no way to promote anything, and the CLI holds no signing key", async () => {
    expect((await hades(h.home, ["learn", "promote"])).code).toBe(ExitCode.usage);
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
      );
    const code = files(join(import.meta.dirname, "../src"))
      .flatMap((f) => readFileSync(f, "utf8").split("\n"))
      .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
      .join("\n");
    expect(code).not.toMatch(
      /signSkill|signRevocationList|PromotionLadder|generateKeyPair|createPrivateKey|generateSigningKey/,
    );
  });
});

describe("the trace key", () => {
  const ref = { table: "traces", column: "sealed", rowId: "t1" } as const;

  it("is one purpose key under the vault's memory domain, and is zeroed when the run ends", async () => {
    const key = await unlockTraceKey(config(), PASS, unsafeTestKdfParams);
    const sealed = key.cipher.seal(ref, "a trace body");
    expect(key.cipher.open(ref, sealed)).toBe("a trace body");

    // What the vault itself derives, to compare against: its `memory` domain field cipher and the
    // purpose key under it. The run process holds only the second.
    const ks = readKeystore(config().vaultDir);
    const wrapper = new PassphraseWrapper(PASS, {
      params: unsafeTestKdfParams,
      unsafeTestKdf: unsafeTestKdfParams,
    });
    const master = await wrapper.unwrap(
      ks.wrappers.find((w) => w.kind === "passphrase")!,
      {
        vaultId: ks.vaultId,
      },
    );
    const full = new KeyRing(master, ks.vaultId);
    try {
      const envelope = Buffer.from(sealed.slice("vf1.".length), "base64");
      expect(() => new FieldCipher(full, "memory").decryptString(ref, envelope)).toThrow();
      const purpose = new KeyRing(Buffer.from(full.key("memory", "learning-traces")), ks.vaultId);
      expect(new FieldCipher(purpose, "memory").decryptString(ref, envelope)).toBe("a trace body");
    } finally {
      full.zeroize();
    }

    // when the run ends the key is gone: a cipher kept past `lock()` neither seals nor opens
    key.lock();
    expect(() => key.cipher.seal(ref, "later")).toThrow();
    expect(() => key.cipher.open(ref, sealed)).toThrow();
  });

  it("does not open with another passphrase", async () => {
    await expect(
      unlockTraceKey(config(), "not the passphrase", unsafeTestKdfParams),
    ).rejects.toMatchObject({
      code: "UNLOCK_FAILED",
    });
  });
});

describe("a recorded run", () => {
  it("is scrubbed and sealed with the vault's field key, and `learn status` shows it", async () => {
    expect((await learnOn()).code).toBe(0);
    const ticket = await openMarketingTicket(h, base);
    const r = await hades(h.home, ["run", ticket, "--json"], {
      ctx: modelCtx({ terms: approvesTheStandIn }),
      io: person(PASS),
    });
    expect(r.code, r.out + r.err).toBe(0);
    const result = r.json().result as { attempts: number; learning: Record<string, number> };
    // one trace per stage attempt, all kept in full because the terms table allows the model
    expect(result.attempts).toBeGreaterThanOrEqual(7);
    expect(result.learning).toMatchObject({
      on: true,
      traces: result.attempts,
      kept: result.attempts,
      withheld: 0,
    });
    expect(r.out + r.err).not.toContain(PASS);

    const s = await status();
    expect(s).toMatchObject({ recording: true, store: true, promotions: 0 });
    expect(s.traces).toMatchObject({
      total: result.attempts,
      kept: result.attempts,
      withheld: 0,
      tainted: 0,
      trainingAllowed: result.attempts,
    });
    expect(s.traces.outcomes).toEqual({ success: result.attempts });
    // levels per task type: nothing has graduated, so everyone who worked on it is at G0
    const history = orgStore((o) => o.sopRuns.require(ticket).history);
    const people = new Set(history.flatMap((x) => (x.employeeId ? [x.employeeId] : [])));
    expect(s.taskTypes).toEqual([
      {
        taskType: "marketing.listening-digest",
        runs: result.attempts,
        kept: result.attempts,
        withheld: 0,
        employees: people.size,
        levels: { G0: people.size, G1: 0, G2: 0, G3: 0 },
        highest: "G0",
      },
    ]);
    // the retro's lesson went through learning's lesson book: stored, not held (the run was clean)
    expect(s.lessons).toMatchObject({ total: 1, byStatus: { accepted: 1 }, held: [] });
    expect(s.candidates.quarantine).toEqual([]);
    const human = await hades(h.home, ["learn", "status"]);
    expect(human.out).toContain("marketing.listening-digest");
    expect(human.out).toContain(`runs recorded: ${result.attempts}`);

    // at rest: metadata in the clear (so it can be queried), steps only as ciphertext
    const raw = rawStore();
    expect(raw).toContain("marketing.listening-digest");
    expect(raw).not.toContain("Finished the build stage");
    // and the vault's key opens them: the steps are all there
    const a = await archive();
    try {
      const rows = a.archive.list();
      expect(rows).toHaveLength(result.attempts);
      // each stage attempt is one recorded run, under the run id the SOP engine wrote in its history
      expect(new Set(rows.map((x) => x.runId))).toEqual(
        new Set(history.flatMap((x) => (x.runId ? [x.runId] : []))),
      );
      const trace = a.archive.get(rows[0]?.id as string);
      expect(trace?.steps.map((x) => x.summary).join("\n")).toContain("Finished the");
      expect(trace?.scrubbed).toBe(true);
      // a body moved to another row does not open: the row is part of what is authenticated
      const sealed = rows[0]?.sealed as string;
      expect(() =>
        a.key.cipher.open({ table: "traces", column: "sealed", rowId: "another-row" }, sealed),
      ).toThrow(LearningError);
      // the sealed form is the vault's field format, not the learning package's own cipher
      expect(sealed.startsWith("vf1.")).toBe(true);
    } finally {
      a.close();
    }
    // every kept run is in the vault's audit chain, by id and outcome only
    const kept = d.vault.audit
      .list({ limit: 2000 })
      .filter((e) => e.action.endsWith("learning.trace.recorded"));
    expect(kept).toHaveLength(result.attempts);
    expect(JSON.stringify(kept)).not.toContain("Finished the");
    expect(d.vault.audit.verifyChain()).toMatchObject({ ok: true });
  });

  it("keeps only metadata when the provider-terms gate blocks the model", async () => {
    expect((await learnOn()).code).toBe(0);
    const ticket = await openMarketingTicket(h, base);
    // the default table has no row for the model that served the run, so its content is withheld
    const r = await hades(h.home, ["run", ticket, "--json"], { ctx: modelCtx(), io: person(PASS) });
    expect(r.code, r.out + r.err).toBe(0);
    const n = (r.json().result as { attempts: number }).attempts;
    expect(r.json().result?.learning).toMatchObject({ traces: n, kept: 0, withheld: n });

    const s = await status();
    expect(s.traces).toMatchObject({ total: n, kept: 0, withheld: n, trainingAllowed: 0 });
    expect((await hades(h.home, ["learn"])).out).toContain(
      `${n} withheld by the provider-terms gate`,
    );
    expect(rawStore()).not.toContain("Finished the");
    const a = await archive();
    try {
      for (const row of a.archive.list()) {
        expect(row).toMatchObject({ contentWithheld: true, trainingAllowed: false });
        const steps = a.archive.get(row.id)?.steps ?? [];
        // one note that says why, and none of what the run did or said
        expect(steps).toHaveLength(1);
        expect(steps[0]?.summary).toContain("content withheld by the provider-terms gate");
        expect(JSON.stringify(steps)).not.toContain("Finished the");
      }
    } finally {
      a.close();
    }
  });

  it("is not recorded without the passphrase, and a wrong one stops the run before it starts", async () => {
    expect((await learnOn()).code).toBe(0);
    const ticket = await openMarketingTicket(h, base);
    const ctx = modelCtx({ terms: approvesTheStandIn });

    const wrong = await hades(h.home, ["run", ticket, "--json"], {
      ctx,
      io: person("not the passphrase"),
    });
    expect(wrong.code).toBe(ExitCode.denied);
    expect(wrong.out + wrong.err).not.toContain("not the passphrase");
    orgStore((o) => expect(o.sopRuns.list()).toEqual([]));

    // no terminal and no --passphrase-stdin: the run goes ahead, unrecorded, and says so
    const quiet = await hades(h.home, ["run", ticket], { ctx });
    expect(quiet.code, quiet.err).toBe(0);
    expect(quiet.err).toContain("this run is not recorded");
    expect((await status()).traces.total).toBe(0);
  });

  it("takes the passphrase from stdin for a script, and records", async () => {
    expect((await learnOn()).code).toBe(0);
    const ticket = await openMarketingTicket(h, base);
    const r = await hades(h.home, ["run", ticket, "--passphrase-stdin", "--json"], {
      ctx: modelCtx({ terms: approvesTheStandIn }),
      io: { stdin: [PASS] },
    });
    expect(r.code, r.out + r.err).toBe(0);
    expect((await status()).traces.kept).toBeGreaterThan(0);
  });
});

describe("a teacher run", () => {
  // the coding-agent CLIs are the adapters' fakes, on a PATH that holds nothing else
  const teach = (ticket: string, ctx: Partial<CliContext>, io: object) =>
    hades(
      h.home,
      [
        "run",
        ticket,
        "--max-steps",
        "2",
        "--teacher",
        "claude-code",
        "--teacher-plan",
        "subscription",
      ],
      {
        ctx: {
          ...modelCtx(ctx),
          env: { HADES_HOME: h.home, PATH: installFakeClis(scratch, ["claude"]) },
        },
        io,
      },
    );
  const counsel = DEFAULT_TERMS.withApproval({
    provider: "claude-code",
    plan: "subscription",
    approvedAt: "2026-12-01T00:00:00.000Z",
    ref: "counsel-memo-2026-12",
  });

  it("is not recorded while no row approves it: not even its metadata", async () => {
    expect((await learnOn()).code).toBe(0);
    const ticket = await openMarketingTicket(h, base);
    const r = await teach(ticket, {}, person(PASS));
    expect(r.err).toContain("does the stages");
    expect(r.err).toContain("not recorded for learning (claude-code/subscription)");
    expect((await status()).traces.total).toBe(0);
  });

  it("is recorded in the CLI's own store once counsel's row approves it, sealed like any other", async () => {
    expect((await learnOn()).code).toBe(0);
    const ticket = await openMarketingTicket(h, base);
    const r = await teach(ticket, { terms: counsel }, person(PASS));
    expect(r.err).not.toContain("not recorded for learning");
    const s = await status();
    expect(s.traces.total).toBeGreaterThan(0);
    expect(s.traces.kept).toBe(s.traces.total);
    expect(rawStore()).not.toContain("pong");
    const a = await archive();
    try {
      const row = a.archive.list()[0];
      expect(row).toMatchObject({
        provider: "claude-code",
        plan: "subscription",
        executorKind: "teacher",
      });
      expect(JSON.stringify(a.archive.get(row?.id as string)?.steps)).toContain("pong");
    } finally {
      a.close();
    }
  });

  it("is dropped, with a line that says so, when learning is off", async () => {
    const ticket = await openMarketingTicket(h, base);
    const r = await teach(ticket, { terms: counsel }, {});
    expect(r.err).toContain("not kept: learning is off");
    expect(existsSync(h.paths.learningDb)).toBe(false);
  });
});

describe("hades learn status", () => {
  it("shows levels per task type, candidate skills in quarantine and held lessons", async () => {
    const at = FIXED_NOW.toISOString();
    const task = "marketing.listening-digest";
    const store = openSqliteStore(h.paths.learningDb);
    try {
      store.graduations.put({
        id: `emp_a:${task}`,
        employeeId: "emp_a",
        taskType: task,
        level: "G1",
        since: at,
        sampleCounter: 0,
        history: [],
      });
      store.graduations.put({
        id: "emp_b:software-development.lint-fix",
        employeeId: "emp_b",
        taskType: "software-development.lint-fix",
        level: "G2",
        since: at,
        sampleCounter: 3,
        history: [],
      });
      store.candidates.put({
        id: "cand_1",
        kind: "skill",
        taskType: task,
        name: "marketing-listening-digest-1a2b3c4d",
        level: "quarantine",
        status: "quarantine",
        clusterKey: "a".repeat(64),
        signature: ["fs.read", "docs.write"],
        sourceTraceIds: ["t1", "t2", "t3"],
        employeeIds: ["emp_a", "emp_b", "emp_c"],
        grantLayer: [],
        scan: { decision: "allow", rules: [] },
        omittedFragments: 0,
        createdAt: at,
        updatedAt: at,
      });
      store.lessons.put({
        id: "les_1",
        traceId: "t1",
        employeeId: "emp_a",
        taskType: task,
        kind: "mistake",
        text: "Check the window before writing the digest.",
        status: "held",
        source: "reviewer",
        heldReason: "the run read content from outside the trust boundary",
        createdAt: at,
      });
      store.spotChecks.put({
        id: "sc_1",
        candidateId: "cand_1",
        evaluationId: "ev_1",
        taskType: task,
        status: "pending",
        sample: [],
        createdAt: at,
      });
    } finally {
      store.close();
    }
    const s = await status();
    expect(s.taskTypes).toEqual([
      expect.objectContaining({
        taskType: task,
        employees: 1,
        levels: { G0: 0, G1: 1, G2: 0, G3: 0 },
        highest: "G1",
      }),
      expect.objectContaining({
        taskType: "software-development.lint-fix",
        levels: { G0: 0, G1: 0, G2: 1, G3: 0 },
        highest: "G2",
      }),
    ]);
    expect(s.candidates).toMatchObject({ total: 1, byStatus: { quarantine: 1 } });
    expect(s.candidates.quarantine).toEqual([
      {
        id: "cand_1",
        name: "marketing-listening-digest-1a2b3c4d",
        kind: "skill",
        taskType: task,
        level: "quarantine",
        scan: "allow",
        sources: 3,
        employees: 3,
      },
    ]);
    expect(s.lessons.held).toEqual([
      {
        id: "les_1",
        taskType: task,
        kind: "mistake",
        reason: "the run read content from outside the trust boundary",
        unlocksAt: null,
        text: "Check the window before writing the digest.",
      },
    ]);
    expect(s.spotChecksPending).toBe(1);
    const human = (await hades(h.home, ["learn", "status"])).out;
    expect(human).toContain("candidate skills in quarantine: 1");
    expect(human).toContain("held lessons: 1");
    expect(human).toContain("spot checks waiting for a person: 1");
    expect(human).toContain("Nothing here is promoted by this command");
  });

  it("fails closed on a damaged store instead of showing a partial picture", async () => {
    const store = openSqliteStore(h.paths.learningDb);
    store.close();
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(h.paths.learningDb);
    raw
      .prepare("INSERT INTO learning_lessons (id, data) VALUES (?, ?)")
      .run("les_bad", '{"nope":true}');
    raw.close();
    const r = await hades(h.home, ["learn", "status", "--json"]);
    expect(r.code).toBe(ExitCode.failure);
    expect(r.json().ok).toBe(false);
  });
});
