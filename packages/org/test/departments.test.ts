import { DepartmentSpec, RESERVED_CLASSES, type ActionClass } from "@hades/schemas";
import { describe, expect, it } from "vitest";
import {
  DEPARTMENTS,
  DEPARTMENT_IDS,
  VETO_HOLDERS,
  departmentsByWeek,
  reservedInCeiling,
  taskTypeFor,
} from "../src/departments";
import { rosterOf } from "../src/hr";
import { RoleRegistry } from "../src/roles";

const classesOf = (id: keyof typeof DEPARTMENTS): Set<ActionClass> =>
  new Set(DEPARTMENTS[id].ceiling.flatMap((g) => g.classes));

describe("department definitions", () => {
  it("are the 13 departments, each valid against the shared schema", () => {
    expect(DEPARTMENT_IDS).toHaveLength(13);
    expect(new Set(DEPARTMENT_IDS).size).toBe(13);
    for (const id of DEPARTMENT_IDS) {
      const d = DEPARTMENTS[id];
      expect(d.id).toBe(id);
      expect(() => DepartmentSpec.parse(d)).not.toThrow();
      expect(d.teams.length).toBeGreaterThan(0);
      expect(d.guardrails.length).toBeGreaterThan(0);
      expect(d.ceiling.length).toBeGreaterThan(0);
      // Every team has a project manager to lead it.
      for (const t of d.teams) expect(t.roles).toContain("project-manager");
    }
  });

  it("gives veto power to Security, Legal & Compliance and QA & Audit, and to nobody else", () => {
    expect([...VETO_HOLDERS].sort()).toEqual(["legal-compliance", "qa-audit", "security"]);
    for (const id of DEPARTMENT_IDS) {
      expect(DEPARTMENTS[id].hasVeto).toBe(VETO_HOLDERS.includes(id));
    }
    // Their guardrails say only the user can override.
    for (const id of VETO_HOLDERS) {
      expect(DEPARTMENTS[id].guardrails.join(" ")).toMatch(/only you can override/i);
    }
  });

  it("never lists a reserved class in a ceiling without saying each use needs approval", () => {
    for (const id of DEPARTMENT_IDS) {
      const d = DEPARTMENTS[id];
      expect([...d.approvalRequired].sort(), id).toEqual([...reservedInCeiling(d)].sort());
      for (const c of d.approvalRequired) expect(RESERVED_CLASSES).toContain(c);
    }
    // The departments that can touch the outside world say so.
    expect(DEPARTMENTS["software-development"].approvalRequired).toEqual(["cloud-resource"]);
    expect(DEPARTMENTS.ops.approvalRequired).toEqual(["cloud-resource"]);
    expect(DEPARTMENTS.marketing.approvalRequired).toEqual(["publish"]);
  });

  it("keeps money, credentials, trading and irreversible actions out of every ceiling", () => {
    for (const id of DEPARTMENT_IDS) {
      for (const c of ["money", "credential", "trading", "irreversible"] as const) {
        expect(classesOf(id).has(c), `${id} ceiling holds ${c}`).toBe(false);
      }
    }
  });

  it("holds Treasury & Trading to paper tools with no withdraw-capable credential or live trade", () => {
    const classes = classesOf("treasury-trading");
    for (const c of ["credential", "money", "trading"] as const) expect(classes.has(c)).toBe(false);
    expect(DEPARTMENTS["treasury-trading"].approvalRequired).toEqual([]);
    const tools = DEPARTMENTS["treasury-trading"].ceiling.map((g) => g.tool);
    expect(tools).toEqual(["paper.*", "market.*", "fs.*"]);
    expect(DEPARTMENTS["treasury-trading"].guardrails.join(" ")).toMatch(
      /no withdraw-capable keys/i,
    );
  });

  it("arrive in waves: week 14, 28 and 38", () => {
    const byWave = (w: 1 | 2 | 3) => DEPARTMENT_IDS.filter((id) => DEPARTMENTS[id].wave === w);
    expect(byWave(1).sort()).toEqual(
      ["executive", "hr", "research-development", "software-development"].sort(),
    );
    expect(byWave(2).sort()).toEqual(["data", "finance", "ops", "qa-audit", "security"].sort());
    expect(byWave(3).sort()).toEqual(
      ["legal-compliance", "marketing", "sales-support", "treasury-trading"].sort(),
    );
    for (const id of DEPARTMENT_IDS) {
      expect(DEPARTMENTS[id].arrivesWeek).toBe({ 1: 14, 2: 28, 3: 38 }[DEPARTMENTS[id].wave]);
    }
    expect(departmentsByWeek(13)).toEqual([]);
    expect([...departmentsByWeek(14)].sort()).toEqual(byWave(1).sort());
    expect([...departmentsByWeek(28)].sort()).toEqual([...byWave(1), ...byWave(2)].sort());
    // Sales & Support also waits for a product to exist.
    expect(departmentsByWeek(38)).not.toContain("sales-support");
    expect(departmentsByWeek(38, true)).toContain("sales-support");
    expect(departmentsByWeek(38, true)).toHaveLength(13);
  });

  it("can staff every wave-1 team from the built-in role templates", () => {
    const roles = new RoleRegistry();
    for (const id of DEPARTMENT_IDS.filter((d) => DEPARTMENTS[d].wave === 1)) {
      for (const r of rosterOf(id)) {
        expect(roles.get(r), `${id} needs role ${r}`).toBeDefined();
        expect(roles.hireableInto(r, id), `${r} into ${id}`).toBe(true);
      }
    }
  });

  it("names task types <department>.<task>, falling back to general", () => {
    for (const id of DEPARTMENT_IDS) {
      const d = DEPARTMENTS[id];
      expect(new Set(d.tasks.map((t) => t.id)).size).toBe(d.tasks.length);
      for (const task of d.tasks) {
        for (const k of task.keywords) {
          // The first task whose keyword matches wins, so check the shape rather than the exact task.
          expect(taskTypeFor(id, `please ${k.trim()} this`)).toMatch(
            new RegExp(`^${id}\\.[a-z0-9-]+$`),
          );
        }
      }
      expect(taskTypeFor(id, "zzz qqq")).toBe(`${id}.general`);
    }
    expect(taskTypeFor("software-development", "Fix the lint errors")).toBe(
      "software-development.lint-fix",
    );
    expect(taskTypeFor("software-development", "Write a README")).toBe("software-development.docs");
  });

  it("the data ceiling is read-only", () => {
    for (const grant of DEPARTMENTS.data.ceiling) expect(grant.classes).toEqual(["read"]);
  });
});
