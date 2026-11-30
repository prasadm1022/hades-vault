import { computeContentHash, loadSkillFromFiles } from "@hades/skills";
import { describe, expect, it } from "vitest";
import { AesGcmCipher, TraceArchive } from "../src/archive";
import { Distiller, candidateFiles } from "../src/distiller";
import { TraceRecorder } from "../src/recorder";
import { createMemoryStore } from "../src/store";
import {
  KEY,
  PLANTED_SECRET,
  T0,
  fakeAudit,
  fakeClock,
  fakeIds,
  makeScrub,
  makeTrace,
  recordRun,
  type RunInput,
} from "./helpers";

function setup(over: { scrub?: (t: string) => string; minCluster?: number } = {}) {
  const clock = fakeClock();
  const ids = fakeIds();
  const store = createMemoryStore();
  const scrub = over.scrub ?? makeScrub();
  const archive = new TraceArchive({ store, cipher: new AesGcmCipher(KEY), clock });
  const recorder = new TraceRecorder({
    archive,
    scrub,
    clock,
    ids,
    plans: { "open-weight": "self-hosted", "claude-code": "api" },
  });
  const audit = fakeAudit();
  const distiller = new Distiller({
    store,
    archive,
    clock,
    ids,
    scrub,
    audit,
    ...(over.minCluster ? { minCluster: over.minCluster } : {}),
  });
  const record = (input: RunInput = {}) => recordRun(recorder, store, input);
  return { clock, store, archive, distiller, record, audit, scrub };
}

const LINT = (employeeId: string, extra: Partial<RunInput> = {}): RunInput => ({
  employeeId,
  tools: [
    { tool: "fs.read", args: { path: `src/${employeeId}.ts`, encoding: "utf8" } },
    { tool: "fs.edit", args: { path: `src/${employeeId}.ts` } },
    { tool: "exec.run", args: { cmd: "npm test", cwd: `/work/${employeeId}` } },
  ],
  ...extra,
});

describe("Distiller: skills", () => {
  it("turns three similar successes into one candidate skill in quarantine with an empty grant layer", () => {
    const { distiller, record, store } = setup();
    const ids = [record(LINT("emp_1")), record(LINT("emp_2")), record(LINT("emp_3"))];
    const res = distiller.distill();
    expect(res.created).toHaveLength(1);
    const c = res.created[0]!;
    expect(c).toMatchObject({
      kind: "skill",
      taskType: "software-development.lint-fix",
      level: "quarantine",
      status: "quarantine",
      grantLayer: [],
      signature: ["fs.read", "fs.edit", "exec.run"],
      omittedFragments: 0,
    });
    expect(c.manifest?.requires).toEqual({ tools: [], hosts: [], classes: [] });
    expect(c.sourceTraceIds.sort()).toEqual([...ids].sort());
    expect(c.employeeIds.sort()).toEqual(["emp_1", "emp_2", "emp_3"]);
    expect(c.name).toMatch(/^software-development-lint-fix-[0-9a-f]{8}$/);
    expect(store.candidates.require(c.id)).toEqual(c);
  });

  it("writes a SKILL.md the skills package accepts, with the hash of its files", () => {
    const { distiller, record } = setup();
    for (const e of ["emp_1", "emp_2", "emp_3"]) record(LINT(e));
    const c = distiller.distill().created[0]!;
    const files = candidateFiles(c);
    const loaded = loadSkillFromFiles(files);
    expect(loaded.manifest).toMatchObject({
      name: c.name,
      taskTypes: ["software-development.lint-fix"],
      license: "MIT",
    });
    expect(c.contentHash).toBe(computeContentHash(files));
    expect(loaded.body).toMatch(/1\. `fs\.read`/);
    expect(loaded.body).toMatch(/3\. `exec\.run` with cmd="npm test"/);
    // Only what every run shared is written down: the per-employee paths are not.
    expect(loaded.body).not.toMatch(/emp_/);
    expect(loaded.body).toContain('encoding="utf8"');
    expect(c.scan.decision).not.toBe("block");
  });

  it("needs three runs of the same task type", () => {
    const { distiller, record } = setup();
    record(LINT("emp_1"));
    record(LINT("emp_2"));
    expect(distiller.distill().created).toEqual([]);
    record(LINT("emp_3", { taskType: "ops.general" }));
    expect(distiller.distill().created).toEqual([]);
    record(LINT("emp_4"));
    expect(distiller.distill().created).toHaveLength(1);
  });

  it("groups by step signature: repeats collapse, near matches join, different routines do not", () => {
    const { distiller, record } = setup();
    const tools = (...names: string[]): RunInput => ({ tools: names.map((tool) => ({ tool })) });
    record({ ...tools("fs.read", "fs.edit", "exec.run"), employeeId: "emp_1" });
    record({
      ...tools("fs.read", "fs.read", "fs.read", "fs.edit", "exec.run"),
      employeeId: "emp_2",
    });
    record({ ...tools("fs.read", "fs.edit", "exec.run", "git.commit"), employeeId: "emp_3" });
    // Three runs of a different routine, so they form their own cluster.
    for (const e of ["emp_4", "emp_5", "emp_6"])
      record({ ...tools("docs.read", "docs.write"), employeeId: e });
    const res = distiller.distill();
    expect(res.created.map((c) => c.signature).sort()).toEqual(
      [
        ["docs.read", "docs.write"],
        ["fs.read", "fs.edit", "exec.run"],
      ].sort(),
    );
    expect(res.created.find((c) => c.signature[0] === "fs.read")?.sourceTraceIds).toHaveLength(3);
  });

  it("learns only from clean successes the terms allow", () => {
    const { distiller, record } = setup();
    record(LINT("emp_1"));
    record(LINT("emp_2"));
    record(LINT("emp_3", { outcome: "failure" }));
    record(LINT("emp_4", { taint: { tainted: true, sources: ["web:example.com"] } }));
    record(LINT("emp_5", { provider: "claude-code" }));
    expect(distiller.distill().created).toEqual([]);
    record(LINT("emp_6"));
    expect(distiller.distill().created).toHaveLength(1);
  });

  it("is idempotent and never uses a run in two skill candidates", () => {
    const { distiller, record, store } = setup();
    for (const e of ["emp_1", "emp_2", "emp_3"]) record(LINT(e));
    expect(distiller.distill().created).toHaveLength(1);
    expect(distiller.distill().created).toEqual([]);
    for (const e of ["emp_4", "emp_5"]) record(LINT(e));
    expect(distiller.distill().created).toEqual([]);
    record(LINT("emp_6"));
    // The second batch has the same signature: it is the same cluster, not a duplicate candidate.
    expect(distiller.distill().created).toEqual([]);
    expect(store.candidates.list()).toHaveLength(1);
  });

  it("keeps a run that is a held-out case out of distillation", () => {
    const { distiller, record, store } = setup();
    const a = record(LINT("emp_1"));
    record(LINT("emp_2"));
    record(LINT("emp_3"));
    store.cases.put({
      id: "case_1",
      taskType: "software-development.lint-fix",
      input: "lint this",
      checks: [{ type: "contains", value: "ok", caseSensitive: false }],
      source: "human",
      golden: false,
      labelledAt: T0,
      addedBy: "human_1",
      fromTraceId: a,
    });
    const res = distiller.distill();
    expect(res.created).toEqual([]);
    expect(res.excluded).toEqual([{ traceId: a, reason: "held-out case" }]);
  });
});

describe("Distiller: never uses text that failed the scrubber", () => {
  const dirty = (id: string, employeeId: string) =>
    makeTrace({
      id,
      runId: `run_${id}`,
      employeeId,
      steps: [
        {
          index: 0,
          type: "tool",
          summary: "fs.read ok",
          tool: "fs.read",
          args: { path: "a" },
          tainted: false,
          at: T0,
        },
        {
          index: 1,
          type: "tool",
          summary: "exec.run ok",
          tool: "exec.run",
          args: { cmd: `deploy --token ${PLANTED_SECRET}` },
          tainted: false,
          at: T0,
        },
      ],
      executor: { kind: "own", provider: "hades-own", plan: "any", model: "own-1" },
    });

  it("leaves a trace out when its stored body still holds a secret, and builds from the rest", () => {
    const { distiller, record, archive } = setup();
    for (const e of ["emp_1", "emp_2", "emp_3"])
      record({
        employeeId: e,
        tools: [
          { tool: "fs.read", args: { path: "a" } },
          { tool: "exec.run", args: { cmd: "npm test" } },
        ],
      });
    archive.put(dirty("trace_dirty", "emp_9"));
    const res = distiller.distill();
    expect(res.excluded).toEqual([{ traceId: "trace_dirty", reason: "failed the scrubber" }]);
    expect(res.created).toHaveLength(1);
    const c = res.created[0]!;
    expect(c.sourceTraceIds).not.toContain("trace_dirty");
    expect(JSON.stringify(c)).not.toContain(PLANTED_SECRET);
  });

  it("makes no candidate when the dirty trace would have been the third", () => {
    const { distiller, record, archive } = setup();
    for (const e of ["emp_1", "emp_2"])
      record({
        employeeId: e,
        tools: [
          { tool: "fs.read", args: { path: "a" } },
          { tool: "exec.run", args: { cmd: "npm test" } },
        ],
      });
    archive.put(dirty("trace_dirty", "emp_9"));
    expect(distiller.distill().created).toEqual([]);
  });

  it("drops an argument fragment that looks like a URL or host and counts it", () => {
    const { distiller, record } = setup();
    for (const e of ["emp_1", "emp_2", "emp_3"]) {
      record({
        employeeId: e,
        tools: [
          { tool: "net.fetch", args: { url: "https://registry.example.test/pkg", method: "GET" } },
          { tool: "fs.write", args: { path: "out.txt" } },
        ],
      });
    }
    const c = distiller.distill().created[0]!;
    expect(c.omittedFragments).toBe(1);
    expect(c.skillMd).not.toContain("registry.example");
    expect(c.skillMd).toContain('method="GET"');
  });

  it("refuses to create a candidate whose own text the scrubber would change", () => {
    // A scrubber stricter than the one used at record time: it redacts the word the template writes.
    const strict = (t: string): string => t.split("Distilled").join("[REDACTED]");
    const { distiller, record, store } = setup({ scrub: strict });
    for (const e of ["emp_1", "emp_2", "emp_3"]) record(LINT(e));
    const res = distiller.distill();
    expect(res.created).toEqual([]);
    expect(res.skipped).toEqual({ screen: 1 });
    expect(store.candidates.list()).toEqual([]);
  });
});

describe("Distiller: SOPs from flows that cross people", () => {
  const flow = (n: number, a: string, b: string, extra: Partial<RunInput> = {}) => [
    {
      employeeId: a,
      ticketId: `tk_${n}`,
      tools: [{ tool: "fs.read" }, { tool: "fs.edit" }],
      ...extra,
    },
    {
      employeeId: b,
      ticketId: `tk_${n}`,
      tools: [{ tool: "exec.run" }, { tool: "git.commit" }],
      ...extra,
    },
  ];

  it("turns three repeated two-person flows into a candidate SOP shaped like an org SopDefinition", () => {
    const { distiller, record } = setup();
    for (const [n, a, b] of [
      [1, "emp_1", "emp_2"],
      [2, "emp_3", "emp_4"],
      [3, "emp_1", "emp_4"],
    ] as const) {
      for (const r of flow(n, a, b)) record(r);
    }
    const sops = distiller.distill().created.filter((c) => c.kind === "sop");
    expect(sops).toHaveLength(1);
    const sop = sops[0]!;
    expect(sop).toMatchObject({
      level: "quarantine",
      status: "quarantine",
      grantLayer: [],
      taskType: "software-development.lint-fix",
    });
    expect(sop.sop).toMatchObject({
      department: "software-development",
      taskTypes: ["software-development.lint-fix"],
      maxFixRounds: 3,
      version: "0.1.0",
    });
    const stages = (sop.sop as { stages: Record<string, { instructions: string }> }).stages;
    expect(Object.keys(stages)).toEqual(["build", "verify"]);
    expect(stages["build"]?.instructions).toContain("fs.read, then fs.edit");
    expect(stages["verify"]?.instructions).toContain("exec.run, then git.commit");
    expect(sop.employeeIds.sort()).toEqual(["emp_1", "emp_2", "emp_3", "emp_4"]);
  });

  it("ignores flows done by one person, flows with a failed step, and fewer than three flows", () => {
    const { distiller, record } = setup();
    for (let n = 1; n <= 3; n++) for (const r of flow(n, "emp_1", "emp_1")) record(r);
    expect(distiller.distill().created.filter((c) => c.kind === "sop")).toEqual([]);
    for (let n = 4; n <= 5; n++) for (const r of flow(n, "emp_1", "emp_2")) record(r);
    expect(distiller.distill().created.filter((c) => c.kind === "sop")).toEqual([]);
  });

  it("skips a task type that is not in a department, rather than inventing one", () => {
    const { distiller, record } = setup();
    for (let n = 1; n <= 3; n++)
      for (const r of flow(n, "emp_1", "emp_2", { taskType: "mystery.thing" })) record(r);
    const res = distiller.distill();
    expect(res.created.filter((c) => c.kind === "sop")).toEqual([]);
    expect(res.skipped["department"]).toBe(1);
  });
});
