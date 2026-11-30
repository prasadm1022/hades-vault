import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LearningError } from "../src/errors";
import type { LessonRecord, GraduationRun, CandidateRecord } from "../src/records";
import {
  LEARNING_MIGRATIONS,
  createMemoryStore,
  openSqliteStore,
  type LearningStore,
} from "../src/store";
import { T0 } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "hv-learning-"));
  dirs.push(d);
  return d;
};

const lesson = (id: string, over: Partial<LessonRecord> = {}): LessonRecord => ({
  id,
  traceId: "trace_1",
  employeeId: "emp_1",
  taskType: "software-development.lint-fix",
  kind: "mistake",
  text: "Run the formatter before the linter.",
  status: "accepted",
  createdAt: T0,
  source: "reviewer",
  ...over,
});

const run = (id: string, over: Partial<GraduationRun> = {}): GraduationRun => ({
  id,
  employeeId: "emp_1",
  taskType: "software-development.lint-fix",
  mode: "assisted",
  level: "G1",
  at: T0,
  passed: true,
  violation: false,
  reviewed: true,
  costUsdMicros: 100,
  reviewUsdMicros: 10,
  ...over,
});

const backends: [string, () => LearningStore][] = [
  ["memory", () => createMemoryStore()],
  ["sqlite", () => openSqliteStore(":memory:")],
];

describe.each(backends)("LearningStore contract (%s)", (_name, make) => {
  it("puts, gets, lists and deletes records", () => {
    const s = make();
    s.lessons.put(lesson("lesson_2"));
    s.lessons.put(lesson("lesson_1", { kind: "pattern" }));
    expect(s.lessons.get("lesson_1")?.kind).toBe("pattern");
    expect(s.lessons.list().map((l) => l.id)).toEqual(["lesson_1", "lesson_2"]);
    expect(s.lessons.delete("lesson_1")).toBe(true);
    expect(s.lessons.delete("lesson_1")).toBe(false);
    expect(s.lessons.get("lesson_1")).toBeUndefined();
    s.close();
  });

  it("replaces a record with the same id", () => {
    const s = make();
    s.lessons.put(lesson("lesson_1"));
    s.lessons.put(lesson("lesson_1", { status: "held", heldReason: "tainted" }));
    expect(s.lessons.list()).toHaveLength(1);
    expect(s.lessons.require("lesson_1").status).toBe("held");
    s.close();
  });

  it("throws not-found from require", () => {
    const s = make();
    expect(() => s.lessons.require("nope")).toThrow(LearningError);
    expect(() => s.lessons.require("nope")).toThrow(/not found/);
    s.close();
  });

  it("filters by string, number and boolean fields", () => {
    const s = make();
    s.gradRuns.put(run("r1", { passed: true, costUsdMicros: 100 }));
    s.gradRuns.put(run("r2", { passed: false, costUsdMicros: 100, employeeId: "emp_2" }));
    s.gradRuns.put(run("r3", { passed: true, costUsdMicros: 7 }));
    expect(s.gradRuns.list({ passed: true }).map((r) => r.id)).toEqual(["r1", "r3"]);
    expect(s.gradRuns.list({ passed: false }).map((r) => r.id)).toEqual(["r2"]);
    expect(s.gradRuns.list({ employeeId: "emp_1", costUsdMicros: 100 }).map((r) => r.id)).toEqual([
      "r1",
    ]);
    expect(s.gradRuns.list({ employeeId: undefined })).toHaveLength(3);
    s.close();
  });

  it("refuses an invalid record and leaves the store unchanged", () => {
    const s = make();
    expect(() => s.lessons.put({ ...lesson("lesson_1"), status: "maybe" } as never)).toThrow();
    expect(() => s.lessons.put({ ...lesson("bad id!") })).toThrow();
    expect(s.lessons.list()).toEqual([]);
    s.close();
  });

  it("refuses a candidate that carries a grant: a distilled candidate has no hands", () => {
    const s = make();
    const cand = {
      id: "cand_1",
      kind: "skill",
      taskType: "software-development.lint-fix",
      name: "lint-fix-abc",
      level: "quarantine",
      status: "quarantine",
      clusterKey: "a".repeat(64),
      signature: ["fs.read"],
      sourceTraceIds: [],
      employeeIds: [],
      grantLayer: [{ tool: "fs.write", classes: ["write-local"], constraints: {} }],
      scan: { decision: "allow", rules: [] },
      omittedFragments: 0,
      createdAt: T0,
      updatedAt: T0,
    } as unknown as CandidateRecord;
    expect(() => s.candidates.put(cand)).toThrow();
    expect(() => s.candidates.put({ ...cand, grantLayer: [] })).not.toThrow();
    s.close();
  });

  it("does not alias stored records", () => {
    const s = make();
    const l = s.lessons.put(lesson("lesson_1"));
    l.text = "changed";
    const got = s.lessons.require("lesson_1");
    got.text = "changed too";
    expect(s.lessons.require("lesson_1").text).toBe("Run the formatter before the linter.");
    s.close();
  });

  it("commits a transaction and rolls it back when it throws", () => {
    const s = make();
    s.transaction(() => {
      s.lessons.put(lesson("lesson_1"));
      s.lessons.put(lesson("lesson_2"));
    });
    expect(s.lessons.list()).toHaveLength(2);
    expect(() =>
      s.transaction(() => {
        s.lessons.put(lesson("lesson_3"));
        s.lessons.delete("lesson_1");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(s.lessons.list().map((l) => l.id)).toEqual(["lesson_1", "lesson_2"]);
    s.close();
  });

  it("undoes only the inner transaction when the caller catches its failure", () => {
    const s = make();
    s.transaction(() => {
      s.lessons.put(lesson("lesson_1"));
      try {
        s.transaction(() => {
          s.lessons.put(lesson("lesson_2"));
          throw new Error("inner");
        });
      } catch {
        // The caller decides to carry on.
      }
      s.lessons.put(lesson("lesson_3"));
    });
    expect(s.lessons.list().map((l) => l.id)).toEqual(["lesson_1", "lesson_3"]);
    s.close();
  });

  it("refuses an async transaction body", () => {
    const s = make();
    expect(() => s.transaction((() => Promise.resolve(1)) as () => unknown)).toThrow(/synchronous/);
    s.close();
  });
});

describe("SqliteLearningStore", () => {
  it("applies each migration once and survives being opened again", () => {
    const dir = tmp();
    const file = join(dir, "learning.db");
    const a = openSqliteStore(file);
    a.lessons.put(lesson("lesson_1"));
    expect(a.migrations()).toEqual(LEARNING_MIGRATIONS.map((m) => m.version));
    a.close();
    const b = openSqliteStore(file);
    expect(b.migrations()).toEqual(LEARNING_MIGRATIONS.map((m) => m.version));
    expect(b.lessons.require("lesson_1").text).toMatch(/formatter/);
    b.close();
  });

  it("fails closed on a row that was edited by hand", () => {
    const dir = tmp();
    const file = join(dir, "learning.db");
    const a = openSqliteStore(file);
    a.lessons.put(lesson("lesson_1"));
    a.close();
    const raw = new DatabaseSync(file);
    raw
      .prepare("UPDATE learning_lessons SET data = ? WHERE id = ?")
      .run('{"id":"lesson_1","status":"zzz"}', "lesson_1");
    raw.close();
    const b = openSqliteStore(file);
    expect(() => b.lessons.get("lesson_1")).toThrow();
    b.close();
  });

  it("rejects a filter field that is not a plain name", () => {
    const s = openSqliteStore(":memory:");
    expect(() => s.lessons.list({ "x') OR 1=1 --": "y" } as never)).toThrow(/bad filter field/);
    s.close();
    writeFileSync(join(tmp(), "unused"), "");
  });
});

describe("MemoryLearningStore", () => {
  it("is independent per instance", () => {
    const a = createMemoryStore();
    const b = createMemoryStore();
    a.lessons.put(lesson("lesson_1"));
    expect(b.lessons.list()).toEqual([]);
  });
});
