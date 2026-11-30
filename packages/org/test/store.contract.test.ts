import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BudgetEnvelope, Charter, Employee, Goal, Team } from "@hades/schemas";
import { afterEach, describe, expect, it } from "vitest";
import { OrgError } from "../src/errors";
import type { OrgTicket } from "../src/model";
import { MemoryOrgStore } from "../src/store/memory";
import { ORG_MIGRATIONS, SqliteOrgStore } from "../src/store/sqlite";
import type { OrgStore } from "../src/store/types";

const T = "2026-06-01T09:00:00.000Z";
const goal = (id: string, over: Partial<Goal> = {}): Goal => ({
  id,
  text: "do a thing",
  source: "console",
  status: "draft",
  taint: { tainted: false, sources: [] },
  createdAt: T,
  ...over,
});
const charter = (id: string, goalId = "goal_1"): Charter => ({
  id,
  goalId,
  title: "t",
  objectives: ["o"],
  constraints: [],
  successCriteria: ["s"],
  priority: 3,
  leadDepartment: "software-development",
  supportingDepartments: [],
  status: "draft",
});
const ticket = (id: string, over: Partial<OrgTicket> = {}): OrgTicket => ({
  id,
  charterId: "ch_1",
  title: "t",
  description: "d",
  department: "software-development",
  taskType: "software-development.bug-fix",
  stage: "brief",
  status: "open",
  dependsOn: [],
  acceptance: ["a"],
  evidence: [],
  fixRounds: 0,
  actionClasses: [],
  createdAt: T,
  updatedAt: T,
  ...over,
});
const employee = (id: string): Employee => ({
  id,
  name: "Ada",
  roleId: "implementer",
  department: "software-development",
  brain: { tier: "teacher", strategyNotesVersion: 0, skills: [] },
  hands: { grants: [] },
  status: "active",
  failedReviews: 0,
  hiredAt: T,
});
const team = (id: string): Team => ({
  id,
  department: "software-development",
  name: "delivery",
  leadId: "emp_1",
  memberIds: ["emp_1"],
  status: "active",
  createdAt: T,
});
const budget = (id: string): BudgetEnvelope => ({
  id,
  scope: "software-development",
  period: "2026-06",
  allocated: { amountMinor: "1000000", currency: "USD", scale: 6 },
  spent: { amountMinor: "0", currency: "USD", scale: 6 },
  movedNetMinor: "0",
});

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const factories: [string, () => OrgStore][] = [
  ["memory", () => new MemoryOrgStore()],
  ["sqlite", () => new SqliteOrgStore(":memory:")],
];

describe.each(factories)("OrgStore contract: %s", (_name, make) => {
  it("round-trips every entity kind and returns copies", () => {
    const s = make();
    s.goals.put(goal("goal_1"));
    s.charters.put(charter("ch_1"));
    s.tickets.put(ticket("tk_1"));
    s.employees.put(employee("emp_1"));
    s.teams.put(team("team_1"));
    s.budgets.put(budget("bud_1"));
    expect(s.goals.get("goal_1")?.text).toBe("do a thing");
    expect(s.charters.get("ch_1")?.priority).toBe(3);
    expect(s.tickets.get("tk_1")?.stage).toBe("brief");
    expect(s.employees.get("emp_1")?.name).toBe("Ada");
    expect(s.teams.get("team_1")?.memberIds).toEqual(["emp_1"]);
    expect(s.budgets.get("bud_1")?.allocated.amountMinor).toBe("1000000");
    // Mutating a returned value must not change what is stored.
    const g = s.goals.get("goal_1")!;
    g.text = "changed";
    expect(s.goals.get("goal_1")?.text).toBe("do a thing");
  });

  it("put replaces, delete removes, require throws not-found", () => {
    const s = make();
    s.goals.put(goal("goal_1"));
    s.goals.put(goal("goal_1", { status: "active" }));
    expect(s.goals.list()).toHaveLength(1);
    expect(s.goals.get("goal_1")?.status).toBe("active");
    expect(s.goals.delete("goal_1")).toBe(true);
    expect(s.goals.delete("goal_1")).toBe(false);
    expect(s.goals.get("goal_1")).toBeUndefined();
    expect(() => s.goals.require("goal_1")).toThrowError(OrgError);
  });

  it("lists in id order and filters by equality", () => {
    const s = make();
    s.tickets.put(ticket("tk_3", { status: "done" }));
    s.tickets.put(ticket("tk_1"));
    s.tickets.put(ticket("tk_2", { charterId: "ch_2" }));
    expect(s.tickets.list().map((t) => t.id)).toEqual(["tk_1", "tk_2", "tk_3"]);
    expect(s.tickets.list({ charterId: "ch_2" }).map((t) => t.id)).toEqual(["tk_2"]);
    expect(s.tickets.list({ status: "done", charterId: "ch_1" }).map((t) => t.id)).toEqual([
      "tk_3",
    ]);
    expect(s.tickets.list({ status: "cancelled" })).toEqual([]);
  });

  it("refuses invalid records and leaves the store unchanged", () => {
    const s = make();
    expect(() => s.goals.put({ ...goal("goal_1"), text: "" })).toThrow();
    expect(() => s.tickets.put(ticket("tk_1", { taskType: "NoDot" }))).toThrow();
    expect(s.goals.list()).toEqual([]);
    expect(s.tickets.list()).toEqual([]);
  });

  it("commits a transaction atomically", () => {
    const s = make();
    s.transaction(() => {
      s.goals.put(goal("goal_1"));
      s.charters.put(charter("ch_1"));
    });
    expect(s.goals.list()).toHaveLength(1);
    expect(s.charters.list()).toHaveLength(1);
  });

  it("rolls back every write when a transaction throws", () => {
    const s = make();
    s.goals.put(goal("goal_0"));
    expect(() =>
      s.transaction(() => {
        s.goals.put(goal("goal_1"));
        s.charters.put(charter("ch_1"));
        s.goals.delete("goal_0");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(s.goals.list().map((g) => g.id)).toEqual(["goal_0"]);
    expect(s.charters.list()).toEqual([]);
  });

  it("nested transactions roll back only the inner scope", () => {
    const s = make();
    s.transaction(() => {
      s.goals.put(goal("goal_1"));
      expect(() =>
        s.transaction(() => {
          s.goals.put(goal("goal_2"));
          throw new Error("inner");
        }),
      ).toThrow("inner");
      s.goals.put(goal("goal_3"));
    });
    expect(s.goals.list().map((g) => g.id)).toEqual(["goal_1", "goal_3"]);
  });

  it("rejects an async transaction body", () => {
    const s = make();
    expect(() => s.transaction((() => Promise.resolve(1)) as () => unknown)).toThrow(/synchronous/);
    expect(s.goals.list()).toEqual([]);
  });

  it("stores org-local records: contracts, SOP state, vetoes, card links", () => {
    const s = make();
    s.tickets.put(
      ticket("tk_1", {
        contract: {
          provider: "research-development",
          consumer: "software-development",
          deliverable: "report",
        },
      }),
    );
    expect(s.tickets.get("tk_1")?.contract?.deliverable).toBe("report");
    s.sopRuns.put({
      id: "tk_1",
      ticketId: "tk_1",
      charterId: "ch_1",
      teamId: "team_1",
      stage: "build",
      status: "ready",
      rev: 0,
      fixRounds: 1,
      history: [],
      findings: [],
      approvedCardIds: [],
      taint: { tainted: false, sources: [] },
      updatedAt: T,
    });
    expect(s.sopRuns.require("tk_1").stage).toBe("build");
    s.vetoes.put({
      id: "veto_1",
      ticketId: "tk_1",
      department: "security",
      raisedBy: "emp_9",
      reason: "secrets in diff",
      status: "active",
      createdAt: T,
    });
    expect(s.vetoes.list({ ticketId: "tk_1", status: "active" })).toHaveLength(1);
    s.cardLinks.put({
      id: "card_1",
      kind: "charter",
      purpose: "charter-confirm",
      subjectId: "ch_1",
      tool: "org.charter.confirm",
      argsHash: "a".repeat(64),
      payload: {},
      createdAt: T,
    });
    expect(s.cardLinks.require("card_1").purpose).toBe("charter-confirm");
  });
});

describe("SqliteOrgStore", () => {
  it("migrations are idempotent across reopen of the same file", () => {
    const dir = mkdtempSync(join(tmpdir(), "org-store-"));
    dirs.push(dir);
    const file = join(dir, "org.db");
    const a = new SqliteOrgStore(file);
    a.goals.put(goal("goal_1"));
    const versions = a.migrations();
    expect(versions).toEqual(ORG_MIGRATIONS.map((m) => m.version));
    a.close();
    const b = new SqliteOrgStore(file);
    expect(b.migrations()).toEqual(versions);
    expect(b.goals.get("goal_1")?.id).toBe("goal_1");
    b.close();
  });

  it("two handles on one file see committed writes and do not re-run migrations", () => {
    const dir = mkdtempSync(join(tmpdir(), "org-store-"));
    dirs.push(dir);
    const file = join(dir, "org.db");
    const a = new SqliteOrgStore(file);
    const b = new SqliteOrgStore(file);
    a.goals.put(goal("goal_1"));
    expect(b.goals.list()).toHaveLength(1);
    expect(b.migrations()).toEqual(a.migrations());
    a.close();
    b.close();
  });

  it("fails closed on a corrupted row", () => {
    const dir = mkdtempSync(join(tmpdir(), "org-store-"));
    dirs.push(dir);
    const file = join(dir, "org.db");
    const a = new SqliteOrgStore(file);
    a.goals.put(goal("goal_1"));
    a.close();
    // Hand-edit the row to violate the schema (status not in the enum).
    const raw = new DatabaseSync(file);
    raw.exec(`UPDATE org_goals SET data = json_set(data, '$.status', 'hacked')`);
    raw.close();
    const b = new SqliteOrgStore(file);
    expect(() => b.goals.get("goal_1")).toThrow();
    b.close();
  });

  it("rejects a filter field that is not a plain identifier", () => {
    const s = new SqliteOrgStore(":memory:");
    expect(() =>
      s.goals.list({ "status') OR 1=1 --": "x" } as unknown as Record<string, never>),
    ).toThrowError(OrgError);
  });
});
