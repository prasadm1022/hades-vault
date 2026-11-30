import type { Charter, DepartmentId } from "@hades/schemas";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MAX_TICKETS_PER_DEPARTMENT,
  assertPlansAcyclic,
  decomposeCharter,
  findCycle,
  inferActionClasses,
  planTickets,
  validateContracts,
} from "../src/decompose";
import { DEPARTMENTS, DEPARTMENT_IDS, VETO_HOLDERS } from "../src/departments";
import type { OrgTicket } from "../src/model";
import { activeCharter, makeWorld } from "./world";

const SEED = 20260601;

const charterOf = (over: Partial<Charter> = {}): Charter => ({
  id: "ch_x",
  goalId: "goal_x",
  title: "Ship the thing",
  objectives: ["Build the thing", "Document the thing"],
  constraints: [],
  successCriteria: ["The thing works", "The thing is documented"],
  priority: 3,
  leadDepartment: "software-development",
  supportingDepartments: [],
  status: "active",
  ...over,
});

const dept = fc.constantFrom(...DEPARTMENT_IDS);
const text = fc.string({ minLength: 0, maxLength: 60 });
const charterArb: fc.Arbitrary<Charter> = fc
  .record({
    lead: dept,
    supporting: fc.uniqueArray(dept, { maxLength: 8 }),
    objectives: fc.array(text, { minLength: 1, maxLength: 9 }),
    criteria: fc.array(text, { minLength: 1, maxLength: 3 }),
    title: text,
  })
  .map(({ lead, supporting, objectives, criteria, title }) =>
    charterOf({
      title,
      objectives,
      successCriteria: criteria,
      leadDepartment: lead,
      supportingDepartments: supporting,
    }),
  );

describe("ticket decomposition", () => {
  it("lays out providers first, the lead's objectives in order, then reviewers last", () => {
    const plans = planTickets(
      charterOf({
        supportingDepartments: ["research-development", "security", "qa-audit"],
        objectives: ["Build the parser", "Document the parser"],
      }),
    );
    expect(plans.map((p) => p.department)).toEqual([
      "research-development",
      "software-development",
      "software-development",
      "security",
      "qa-audit",
    ]);
    expect(plans.map((p) => p.dependsOn)).toEqual([[], [0], [1], [1, 2], [1, 2]]);
    // Every ticket outside the lead department names provider, consumer and deliverable.
    expect(plans[0]!.contract).toMatchObject({
      provider: "research-development",
      consumer: "software-development",
    });
    expect(plans[3]!.contract).toMatchObject({
      provider: "software-development",
      consumer: "security",
    });
    for (const p of plans) {
      if (p.contract) expect(p.contract.deliverable.length).toBeGreaterThan(0);
      else expect(p.department).toBe("software-development");
    }
  });

  it("is acyclic by construction, and every ticket has acceptance criteria and a department task type", () => {
    fc.assert(
      fc.property(charterArb, (charter) => {
        const plans = planTickets(charter);
        expect(() => assertPlansAcyclic(plans)).not.toThrow();
        plans.forEach((p, i) => {
          expect(p.dependsOn.every((d) => Number.isInteger(d) && d >= 0 && d < i)).toBe(true);
          expect(p.acceptance.length).toBeGreaterThanOrEqual(1);
          expect(p.acceptance.every((a) => a.trim().length > 0)).toBe(true);
          expect(p.taskType).toMatch(new RegExp(`^${p.department}\\.[a-z0-9-]+$`));
          expect(new Set(p.dependsOn).size).toBe(p.dependsOn.length);
        });
        const supporting = charter.supportingDepartments.filter(
          (d) => d !== charter.leadDepartment,
        );
        const leadCount = Math.min(charter.objectives.length, MAX_TICKETS_PER_DEPARTMENT);
        expect(plans).toHaveLength(supporting.length + leadCount);
        for (const p of plans) {
          if (p.department !== charter.leadDepartment) expect(p.contract).toBeDefined();
        }
        // Veto holders review after the lead's work, never before it.
        const lastLead = plans.map((p) => p.department).lastIndexOf(charter.leadDepartment);
        plans.forEach((p, i) => {
          if (p.department !== charter.leadDepartment && VETO_HOLDERS.includes(p.department)) {
            expect(i).toBeGreaterThan(lastLead);
          }
        });
      }),
      { seed: SEED, numRuns: 300 },
    );
  });

  it("stores tickets with no cycle and every cross-department contract in place", async () => {
    await fc.assert(
      fc.asyncProperty(charterArb, async (charter) => {
        const w = makeWorld();
        const goal = {
          id: charter.goalId,
          text: "x",
          source: "console" as const,
          status: "active" as const,
          taint: { tainted: false, sources: [] },
          createdAt: "2026-06-01T09:00:00.000Z",
        };
        w.store.goals.put(goal);
        w.store.charters.put(charter);
        const tickets = await decomposeCharter(w.deps, charter, goal);
        expect(findCycle(tickets)).toBeUndefined();
        expect(validateContracts(tickets, charter.leadDepartment)).toEqual([]);
        expect(w.store.tickets.list({ charterId: charter.id })).toHaveLength(tickets.length);
        for (const t of tickets) {
          expect(t.stage).toBe("brief");
          expect(t.status).toBe("open");
          expect(t.acceptance.length).toBeGreaterThanOrEqual(1);
        }
      }),
      { seed: SEED, numRuns: 100 },
    );
  });

  it("refuses plans that point at themselves, forwards, nothing or a fraction", () => {
    for (const dependsOn of [[0], [1], [5], [-1], [0.5], [Number.NaN]]) {
      expect(
        () => assertPlansAcyclic([{ dependsOn }, { dependsOn: [] }]),
        String(dependsOn),
      ).toThrow();
    }
    expect(() => assertPlansAcyclic([{ dependsOn: [] }, { dependsOn: [0] }])).not.toThrow();
  });

  it("finds a cycle in stored tickets, a self loop, and ignores dependencies that do not exist", () => {
    const t = (id: string, dependsOn: string[]) => ({ id, dependsOn });
    expect(findCycle([t("a", ["b"]), t("b", ["a"])])).toEqual(["a", "b", "a"]);
    expect(findCycle([t("a", ["a"])])).toEqual(["a", "a"]);
    expect(findCycle([t("a", ["b"]), t("b", ["c"]), t("c", ["a"])])).toBeDefined();
    expect(findCycle([t("a", []), t("b", ["a"]), t("c", ["a", "b"])])).toBeUndefined();
    expect(findCycle([t("a", ["ghost"])])).toBeUndefined();
  });

  it("checks contracts: who provides what to whom is explicit for every cross-department ticket", async () => {
    const w = makeWorld();
    const { charter, tickets } = await activeCharter(w);
    expect(validateContracts(tickets, charter.leadDepartment)).toEqual([]);
    const ticket = (over: Partial<OrgTicket>): OrgTicket => ({ ...tickets[0]!, ...over });
    const legal = "legal-compliance" as const;
    const sw = "software-development" as const;
    const sec = ticket({ id: "tk_s", department: "security", contract: undefined });
    expect(validateContracts([sec], sw).join()).toMatch(/without a contract/);
    const same = ticket({
      id: "tk_a",
      department: legal,
      contract: { provider: legal, consumer: legal, deliverable: "x" },
    });
    expect(validateContracts([same], sw).join()).toMatch(/provider equals consumer/);
    const stranger = ticket({
      id: "tk_b",
      department: legal,
      contract: { provider: "security", consumer: "data", deliverable: "x" },
    });
    expect(validateContracts([stranger], sw).join()).toMatch(/names neither side/);
    const blank = ticket({
      id: "tk_c",
      department: legal,
      contract: { provider: legal, consumer: sw, deliverable: "  " },
    });
    expect(validateContracts([blank], sw).join()).toMatch(/no deliverable/);
    // A dependency across departments needs a contract that covers that pair.
    const base = ticket({ id: "tk_base", department: sw, contract: undefined });
    const dependent = ticket({
      id: "tk_dep",
      department: legal,
      dependsOn: [base.id],
      contract: { provider: "security", consumer: legal, deliverable: "x" },
    });
    expect(validateContracts([base, dependent], sw).join()).toMatch(/across departments/);
  });

  it("only decomposes an active charter, once", async () => {
    const w = makeWorld();
    const goal = {
      id: "goal_x",
      text: "x",
      source: "console" as const,
      status: "active" as const,
      taint: { tainted: false, sources: [] },
      createdAt: "2026-06-01T09:00:00.000Z",
    };
    const draft = charterOf({ status: "draft" });
    await expect(decomposeCharter(w.deps, draft, goal)).rejects.toMatchObject({
      code: "invalid-state",
    });
    await expect(
      decomposeCharter(w.deps, charterOf(), { ...goal, status: "confirmed" }),
    ).rejects.toMatchObject({ code: "invalid-state" });
    w.store.goals.put(goal);
    w.store.charters.put(charterOf());
    await decomposeCharter(w.deps, charterOf(), goal);
    await expect(decomposeCharter(w.deps, charterOf(), goal)).rejects.toMatchObject({
      code: "invalid-state",
    });
  });

  it("splits a charter with more objectives than a department takes on at once", () => {
    const objectives = Array.from({ length: 12 }, (_, i) => `Objective number ${i + 1}`);
    const plans = planTickets(charterOf({ objectives }));
    expect(plans).toHaveLength(MAX_TICKETS_PER_DEPARTMENT);
    expect(plans.map((p) => p.dependsOn)).toEqual([[], [0], [1], [2], [3]]);
  });

  describe("action classes the work may need", () => {
    const ceilingClasses = (d: DepartmentId) =>
      new Set(DEPARTMENTS[d].ceiling.flatMap((g) => g.classes));

    it("never plans for a class the department's ceiling could not hold", () => {
      fc.assert(
        fc.property(dept, fc.string({ maxLength: 120 }), (d, t) => {
          const classes = inferActionClasses(t, d);
          expect(classes.length).toBeGreaterThan(0);
          const allowed = ceilingClasses(d);
          for (const c of classes) expect(allowed.has(c)).toBe(true);
        }),
        { seed: SEED, numRuns: 300 },
      );
    });

    it("plans for a reserved class only when the words suggest it and the ceiling allows it", () => {
      expect(inferActionClasses("deploy the service", "software-development")).toContain(
        "cloud-resource",
      );
      expect(inferActionClasses("fix the typo", "software-development")).not.toContain(
        "cloud-resource",
      );
      expect(inferActionClasses("publish the newsletter", "marketing")).toContain("publish");
      // These ceilings never hold such classes, whatever the text says.
      for (const [d, words] of [
        ["treasury-trading", "trade the portfolio now"],
        ["finance", "pay the invoice and wire the refund"],
        ["research-development", "delete everything and use the api key"],
        ["marketing", "pay and trade and destroy"],
      ] as const) {
        const classes = inferActionClasses(words, d);
        expect(classes).not.toContain("trading");
        expect(classes).not.toContain("money");
        expect(classes).not.toContain("credential");
        expect(classes).not.toContain("irreversible");
      }
    });
  });
});
