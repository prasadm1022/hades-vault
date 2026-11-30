import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuditPort } from "@hades/schemas";
import { afterEach, describe, expect, it } from "vitest";
import { AesGcmCipher, TraceArchive, type CipherRef, type TraceCipher } from "../src/archive";
import { TraceRecorder, toolStatus } from "../src/recorder";
import { createMemoryStore, openSqliteStore } from "../src/store";
import { DEFAULT_TERMS } from "../src/terms";
import {
  KEY,
  PLANTED_PASSWORD,
  PLANTED_SECRET,
  fakeClock,
  fakeIds,
  makeScrub,
  recordRun,
  runEvents,
  type RunInput,
} from "./helpers";

const OPEN = { "open-weight": "self-hosted" };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Audited {
  actor: string;
  action: string;
  subject?: string;
  data?: Record<string, unknown>;
}
const fakeAudit = (): AuditPort & { entries: Audited[] } => {
  const entries: Audited[] = [];
  return {
    entries,
    append: async (e) => {
      entries.push(e);
      return { seq: entries.length } as never;
    },
  };
};

/** Remembers everything it was asked to seal, so a test can see what would have reached disk. */
const spyCipher = (inner: TraceCipher): TraceCipher & { plaintexts: string[] } => {
  const plaintexts: string[] = [];
  return {
    plaintexts,
    seal: (ref, text) => {
      plaintexts.push(text);
      return inner.seal(ref, text);
    },
    open: (ref, sealed) => inner.open(ref, sealed),
  };
};

function setup() {
  const clock = fakeClock();
  const store = createMemoryStore();
  const cipher = spyCipher(new AesGcmCipher(KEY));
  const archive = new TraceArchive({ store, cipher, clock });
  const audit = fakeAudit();
  const recorder = new TraceRecorder({
    archive,
    scrub: makeScrub(),
    clock,
    ids: fakeIds(),
    plans: OPEN,
    audit,
  });
  return { clock, store, cipher, archive, audit, recorder };
}

describe("TraceRecorder: building a trace", () => {
  it("turns a run's events into a schema v1 trace and stores it", () => {
    const { recorder, store, archive } = setup();
    const id = recordRun(recorder, store, {
      runId: "run_a",
      ticketId: "tk_1",
      tools: [
        { tool: "fs.read", args: { path: "a.ts" }, summary: "read 40 lines" },
        { tool: "exec.run", args: { cmd: "npm test" }, status: "error", summary: "1 failed" },
      ],
      outcome: "failure",
      finalText: "tests still fail",
      costUsdMicros: 2500,
    });
    const t = archive.get(id)!;
    expect(t).toMatchObject({
      schemaVersion: 1,
      runId: "run_a",
      ticketId: "tk_1",
      employeeId: "emp_1",
      taskType: "software-development.lint-fix",
      outcome: "failure",
      scrubbed: true,
      cost: { inputTokens: 100, outputTokens: 50, usdMicros: 2500 },
      executor: {
        provider: "open-weight",
        plan: "self-hosted",
        model: "qwen-coder",
        kind: "teacher",
      },
      trainingAllowed: true,
    });
    const tools = t.steps.filter((s) => s.type === "tool");
    expect(tools.map((s) => [s.tool, s.summary, s.resultSummary])).toEqual([
      ["fs.read", "fs.read ok", "read 40 lines"],
      ["exec.run", "exec.run error", "1 failed"],
    ]);
    expect(tools.map(toolStatus)).toEqual(["ok", "error"]);
    expect(t.steps.map((s) => s.index)).toEqual(t.steps.map((_, i) => i));
    expect(t.steps.at(-1)).toMatchObject({ type: "note", summary: "final: tests still fail" });
    expect(t.steps.some((s) => s.type === "model")).toBe(true);
  });

  it("maps run outcomes onto trace outcomes", () => {
    const { recorder, store, archive } = setup();
    const out = (outcome: NonNullable<RunInput["outcome"]>) =>
      archive.get(recordRun(recorder, store, { outcome }))!.outcome;
    expect(out("success")).toBe("success");
    expect(out("failure")).toBe("failure");
    expect(out("aborted")).toBe("aborted");
    expect(out("needs-approval")).toBe("partial");
    expect(out("budget-exceeded")).toBe("partial");
  });

  it("records approvals, guard trips and taint as steps", () => {
    const { recorder, store, archive } = setup();
    const events = runEvents({
      guard: { reason: "same failure 3 times", tool: "exec.run", failures: 3 },
      taint: { tainted: true, sources: ["web:example.com"] },
    });
    for (const e of events) recorder.emit(e);
    const t = archive.get(store.traces.list()[0]!.id)!;
    expect(t.steps.some((s) => s.summary.startsWith("guard stopped the run"))).toBe(true);
    expect(
      t.steps.some((s) => s.type === "note" && s.tainted && s.summary.includes("web:example.com")),
    ).toBe(true);
  });

  it("bounds the steps it keeps and says how many it left out", () => {
    const clock = fakeClock();
    const store = createMemoryStore();
    const archive = new TraceArchive({ store, cipher: new AesGcmCipher(KEY), clock });
    const recorder = new TraceRecorder({
      archive,
      scrub: makeScrub(),
      clock,
      ids: fakeIds(),
      plans: OPEN,
      maxSteps: 4,
    });
    const tools = Array.from({ length: 10 }, (_, i) => ({ tool: `t${i}` }));
    const id = recordRun(recorder, store, { tools });
    const t = archive.get(id)!;
    expect(t.steps.filter((s) => s.type === "tool")).toHaveLength(3);
    expect(t.steps.some((s) => /further steps omitted/.test(s.summary))).toBe(true);
  });

  it("ignores events for a run it never saw start, and does not record a run that never ends", () => {
    const { recorder, store } = setup();
    const events = runEvents({ runId: "run_orphan" });
    for (const e of events.slice(1)) recorder.emit(e);
    expect(store.traces.list()).toHaveLength(0);
    const open = runEvents({ runId: "run_open" });
    for (const e of open.slice(0, -1)) recorder.emit(e);
    expect(store.traces.list()).toHaveLength(0);
    recorder.abandon("run_open");
    recorder.emit(open.at(-1)!);
    expect(store.traces.list()).toHaveLength(0);
  });
});

describe("TraceRecorder: scrubbing", () => {
  it("scrubs a planted secret out of arguments, results, final text, taint and the audit log before anything is sealed", async () => {
    const { recorder, store, cipher, archive, audit } = setup();
    const id = recordRun(recorder, store, {
      tools: [
        {
          tool: "net.fetch",
          args: {
            url: "https://api.example.test/x",
            headers: { authorization: `Bearer ${PLANTED_SECRET}` },
          },
          summary: `got a key ${PLANTED_SECRET}`,
        },
        { tool: "exec.run", args: { cmd: `login --password ${PLANTED_PASSWORD}` } },
      ],
      finalText: `my key is ${PLANTED_SECRET}`,
      taint: { tainted: true, sources: [`web:example.test/?k=${PLANTED_SECRET}`] },
    });
    await recorder.flush();
    for (const text of cipher.plaintexts) {
      expect(text).not.toContain(PLANTED_SECRET);
      expect(text).not.toContain(PLANTED_PASSWORD);
    }
    expect(cipher.plaintexts.join("")).toContain("[REDACTED]");
    expect(JSON.stringify(archive.get(id))).not.toContain(PLANTED_SECRET);
    expect(JSON.stringify(store.traces.list())).not.toContain(PLANTED_SECRET);
    expect(JSON.stringify(audit.entries)).not.toContain(PLANTED_SECRET);
  });

  it("never lets a planted secret reach the database file, even with no encryption at all", () => {
    const dir = mkdtempSync(join(tmpdir(), "hv-rec-"));
    dirs.push(dir);
    const store = openSqliteStore(join(dir, "learning.db"));
    const clock = fakeClock();
    // An identity cipher: whatever the recorder hands over lands in the file as written.
    const plain: TraceCipher = { seal: (_r: CipherRef, t: string) => t, open: (_r, s) => s };
    const recorder = new TraceRecorder({
      archive: new TraceArchive({ store, cipher: plain, clock }),
      scrub: makeScrub(),
      clock,
      ids: fakeIds(),
      plans: OPEN,
    });
    recordRun(recorder, store, {
      tools: [{ tool: "net.fetch", args: { token: PLANTED_SECRET }, summary: PLANTED_SECRET }],
      finalText: PLANTED_SECRET,
    });
    store.close();
    let bytes = "";
    for (const f of readdirSync(dir)) bytes += readFileSync(join(dir, f)).toString("latin1");
    expect(bytes).toContain("net.fetch");
    expect(bytes).toContain("[REDACTED]");
    expect(bytes).not.toContain(PLANTED_SECRET);
  });

  it("encrypts the body: tool names and arguments are not readable in the database file", () => {
    const dir = mkdtempSync(join(tmpdir(), "hv-rec-"));
    dirs.push(dir);
    const store = openSqliteStore(join(dir, "learning.db"));
    const clock = fakeClock();
    const archive = new TraceArchive({ store, cipher: new AesGcmCipher(KEY), clock });
    const recorder = new TraceRecorder({
      archive,
      scrub: makeScrub(),
      clock,
      ids: fakeIds(),
      plans: OPEN,
    });
    const id = recordRun(recorder, store, {
      tools: [{ tool: "fs.edit", args: { path: "secret-project/plan.md" } }],
    });
    expect(archive.get(id)?.steps.some((s) => s.tool === "fs.edit")).toBe(true);
    store.close();
    let bytes = "";
    for (const f of readdirSync(dir)) bytes += readFileSync(join(dir, f)).toString("latin1");
    expect(bytes).not.toContain("fs.edit");
    expect(bytes).not.toContain("secret-project");
  });

  it("drops a trace when scrubbing the finished document still changes it (fail closed)", () => {
    const clock = fakeClock();
    const store = createMemoryStore();
    const archive = new TraceArchive({ store, cipher: new AesGcmCipher(KEY), clock });
    // A scrubber that is not idempotent: every pass adds a character after "done", so a second pass differs.
    const unstable = (t: string): string => t.split("done").join("done!");
    const recorder = new TraceRecorder({
      archive,
      scrub: unstable,
      clock,
      ids: fakeIds(),
      plans: OPEN,
    });
    for (const e of runEvents()) recorder.emit(e);
    expect(store.traces.list()).toHaveLength(0);
    expect(recorder.issues[0]?.message).toMatch(/still found something/);
  });

  it("drops one trace when the store fails and keeps the run unaffected", async () => {
    const audit = fakeAudit();
    const clock = fakeClock();
    const broken = {
      put: () => {
        throw new Error("disk full");
      },
    } as unknown as TraceArchive;
    const recorder = new TraceRecorder({
      archive: broken,
      scrub: makeScrub(),
      clock,
      ids: fakeIds(),
      plans: OPEN,
      audit,
    });
    expect(() => {
      for (const e of runEvents({ runId: "run_z" })) recorder.emit(e);
    }).not.toThrow();
    await recorder.flush();
    expect(recorder.issues).toEqual([{ runId: "run_z", message: "recorder error: disk full" }]);
    expect(audit.entries.map((e) => e.action)).toContain("learning.trace.dropped");
  });
});

describe("TraceRecorder: the provider-terms gate and taint decide trainingAllowed", () => {
  it("withholds the content of a closed teacher by default and keeps only metadata", async () => {
    const { store, archive, audit } = setup();
    const recorder2 = new TraceRecorder({
      archive,
      scrub: makeScrub(),
      clock: fakeClock(),
      ids: fakeIds(),
      plans: { "claude-code": "api" },
      audit,
    });
    const id = recordRun(recorder2, store, {
      provider: "claude-code",
      model: "claude-x",
      tools: [{ tool: "fs.edit", args: { path: "src/x.ts" }, summary: "edited 3 lines" }],
      costUsdMicros: 9000,
    });
    const rec = store.traces.require(id);
    expect(rec).toMatchObject({
      contentWithheld: true,
      trainingAllowed: false,
      costUsdMicros: 9000,
      outcome: "success",
    });
    expect(rec.trainingBlockReason).toMatch(/counsel has not approved/);
    const t = archive.get(id)!;
    expect(t.trainingAllowed).toBe(false);
    expect(t.steps).toHaveLength(1);
    expect(t.steps[0]?.summary).toMatch(/content withheld/);
    expect(JSON.stringify(t)).not.toContain("src/x.ts");
    await recorder2.flush();
    expect(audit.entries.find((e) => e.action === "learning.trace.recorded")?.data).toMatchObject({
      contentWithheld: true,
      trainingAllowed: false,
    });
  });

  it("records the same teacher in full once counsel's approval is on file", () => {
    const { store, archive } = setup();
    const terms = DEFAULT_TERMS.withApproval({
      provider: "claude-code",
      plan: "api",
      approvedAt: "2026-12-05T00:00:00.000Z",
      ref: "memo-7",
    });
    const recorder = new TraceRecorder({
      archive,
      scrub: makeScrub(),
      clock: fakeClock(),
      ids: fakeIds(),
      terms,
      plans: { "claude-code": "api" },
    });
    const id = recordRun(recorder, store, {
      provider: "claude-code",
      tools: [{ tool: "fs.edit" }],
    });
    const t = archive.get(id)!;
    expect(store.traces.require(id).contentWithheld).toBe(false);
    expect(t.trainingAllowed).toBe(true);
    expect(t.steps.some((s) => s.tool === "fs.edit")).toBe(true);
  });

  it("blocks a provider whose plan is unknown, and one that is not in the table", () => {
    const { store, archive } = setup();
    const noPlans = new TraceRecorder({
      archive,
      scrub: makeScrub(),
      clock: fakeClock(),
      ids: fakeIds(),
    });
    expect(
      store.traces.require(recordRun(noPlans, store, { provider: "open-weight" })).trainingAllowed,
    ).toBe(false);
    const rec = new TraceRecorder({
      archive,
      scrub: makeScrub(),
      clock: fakeClock(),
      ids: fakeIds(),
      plans: { mystery: "api" },
    });
    expect(
      store.traces.require(recordRun(rec, store, { provider: "mystery" })).trainingBlockReason,
    ).toMatch(/no terms row/);
  });

  it("allows company-generated work from the employee's own brain, but not a closed teacher relabelled as own", () => {
    const { store, archive } = setup();
    const rec = new TraceRecorder({
      archive,
      scrub: makeScrub(),
      clock: fakeClock(),
      ids: fakeIds(),
      plans: { "claude-code": "api" },
    });
    expect(
      store.traces.require(recordRun(rec, store, { provider: "hades-own", tier: "own" }))
        .trainingAllowed,
    ).toBe(true);
    expect(
      store.traces.require(recordRun(rec, store, { provider: "claude-code", tier: "own" }))
        .trainingAllowed,
    ).toBe(false);
  });

  it("withholds the whole run when any one of the models that served it is blocked", () => {
    const { store, archive } = setup();
    const clock = fakeClock();
    const rec = new TraceRecorder({
      archive,
      scrub: makeScrub(),
      clock,
      ids: fakeIds(),
      plans: { ...OPEN, codex: "api" },
    });
    const events = runEvents({ runId: "run_mix" });
    const extra = {
      ...events[1]!,
      seq: 99,
      provider: "codex",
      model: "codex-1",
    } as (typeof events)[number];
    for (const e of [events[0]!, events[1]!, extra, ...events.slice(2)]) rec.emit(e);
    const r = store.traces.list({ runId: "run_mix" })[0]!;
    expect(r.contentWithheld).toBe(true);
    expect(r.trainingAllowed).toBe(false);
  });

  it("stores a tainted run but never marks it as training data", () => {
    const { recorder, store, archive } = setup();
    const id = recordRun(recorder, store, {
      taint: { tainted: true, sources: ["web:example.com"] },
      tools: [{ tool: "net.fetch", tainted: true }],
    });
    const rec = store.traces.require(id);
    expect(rec).toMatchObject({ tainted: true, trainingAllowed: false, contentWithheld: false });
    expect(rec.trainingBlockReason).toMatch(/outside the trust boundary \(web:example.com\)/);
    const t = archive.get(id)!;
    expect(t.taint).toEqual({ tainted: true, sources: ["web:example.com"] });
    expect(t.steps.some((s) => s.tool === "net.fetch" && s.tainted)).toBe(true);
    expect(t.steps.length).toBeGreaterThan(1);
  });

  it("treats a run with no model call as not recordable for learning", () => {
    const { recorder, store } = setup();
    const events = runEvents({ runId: "run_nomodel", tools: [] }).filter(
      (e) => e.type !== "model-call",
    );
    for (const e of events) recorder.emit(e);
    const r = store.traces.list({ runId: "run_nomodel" })[0]!;
    expect(r.trainingAllowed).toBe(false);
    expect(r.trainingBlockReason).toMatch(/no model call/);
  });
});

describe("TraceRecorder: retention and sealing", () => {
  it("keeps traces for the configured number of days and purges them after", () => {
    const clock = fakeClock();
    const store = createMemoryStore();
    const archive = new TraceArchive({
      store,
      cipher: new AesGcmCipher(KEY),
      clock,
      retention: { contentDays: 2, taintedDays: 1, withheldDays: 5 },
    });
    const rec = new TraceRecorder({
      archive,
      scrub: makeScrub(),
      clock,
      ids: fakeIds(),
      plans: { ...OPEN, codex: "api" },
    });
    const clean = recordRun(rec, store);
    const tainted = recordRun(rec, store, { taint: { tainted: true, sources: ["web:x"] } });
    const withheld = recordRun(rec, store, { provider: "codex" });
    const days = (id: string): number =>
      (Date.parse(store.traces.require(id).retainUntil) -
        Date.parse(store.traces.require(id).recordedAt)) /
      86_400_000;
    expect([days(clean), days(tainted), days(withheld)]).toEqual([2, 1, 5]);
    clock.advance(1 * 86_400_000);
    expect(archive.purgeExpired()).toBe(1);
    expect(store.traces.get(tainted)).toBeUndefined();
    clock.advance(1 * 86_400_000);
    expect(archive.purgeExpired()).toBe(1);
    clock.advance(10 * 86_400_000);
    expect(archive.purgeExpired()).toBe(1);
    expect(store.traces.list()).toHaveLength(0);
  });

  it("defaults to 90, 30 and 365 days", () => {
    const { archive } = setup();
    expect(archive.retention).toEqual({ contentDays: 90, taintedDays: 30, withheldDays: 365 });
    expect(
      () =>
        new TraceArchive({
          store: createMemoryStore(),
          cipher: new AesGcmCipher(KEY),
          clock: fakeClock(),
          retention: { contentDays: 0 },
        }),
    ).toThrow();
  });

  it("refuses a sealed body that was altered or moved to another row", () => {
    const { recorder, store, archive } = setup();
    const a = recordRun(recorder, store);
    const b = recordRun(recorder, store);
    const ra = store.traces.require(a);
    const rb = store.traces.require(b);
    store.traces.put({ ...rb, sealed: ra.sealed });
    expect(() => archive.get(b)).toThrow(/integrity check/);
    const tampered = ra.sealed.slice(0, -4) + (ra.sealed.endsWith("AAAA") ? "BBBB" : "AAAA");
    store.traces.put({ ...ra, sealed: tampered });
    expect(() => archive.get(a)).toThrow(/integrity|too short|could not be read/);
  });

  it("needs a 32-byte key and never repeats an IV", () => {
    expect(() => new AesGcmCipher(new Uint8Array(16))).toThrow(/32-byte/);
    const c = new AesGcmCipher(KEY);
    const ref: CipherRef = { table: "traces", column: "sealed", rowId: "t1" };
    expect(c.seal(ref, "x")).not.toBe(c.seal(ref, "x"));
    expect(c.open(ref, c.seal(ref, "héllo"))).toBe("héllo");
  });
});
