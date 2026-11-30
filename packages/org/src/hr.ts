import {
  canonicalJson,
  type DepartmentId,
  type Employee,
  type GraduationLevel,
  type Grant,
  type Id,
  type RoleTemplate,
  type Team,
} from "@hades/schemas";
import { audit, logDecision, nowIso, type OrgDeps } from "./context";
import { DEPARTMENTS } from "./departments";
import { fail } from "./errors";
import { intersectGrants } from "./grants";
import type { RoleRegistry } from "./roles";
import { oneLine } from "./text";

/** Retire after this many failed reviews, or at once on a guardrail breach. */
export const MAX_FAILED_REVIEWS = 2;
export const PROJECT_MANAGER = "project-manager";

const NAMES = [
  "Ada",
  "Brook",
  "Cleo",
  "Dara",
  "Eli",
  "Faye",
  "Gus",
  "Hana",
  "Ivo",
  "Jade",
  "Kai",
  "Lena",
  "Milo",
  "Nora",
  "Omar",
  "Pia",
  "Quinn",
  "Rhea",
  "Sam",
  "Tess",
  "Uma",
  "Vic",
  "Wren",
  "Xan",
  "Yara",
  "Zed",
];

export interface FormTeamInput {
  department: DepartmentId;
  /** Role ids the work needs. A project manager is always added as the team lead. */
  needs: readonly string[];
  /** The charter the team will work on; reused teams are re-assigned to it. */
  charterId?: Id;
  requestedBy?: string;
}

export interface FormTeamResult {
  team: Team;
  members: Employee[];
  reused: boolean;
  hired: Employee[];
}

export interface RetireResult {
  employee: Employee;
  retired: boolean;
  replacement?: Employee;
}

/** Roles a department's teams are made of (plus the generic project manager). */
export const rosterOf = (department: DepartmentId): string[] => [
  ...new Set([PROJECT_MANAGER, ...DEPARTMENTS[department].teams.flatMap((t) => t.roles)]),
];

/** The default needs for a department: its first team's roles. */
export const defaultNeeds = (department: DepartmentId): string[] => [
  ...new Set(DEPARTMENTS[department].teams[0]?.roles ?? [PROJECT_MANAGER]),
];

/** Hands must be within the department ceiling; HR can only narrow what a role asks for. */
export function handsWithinCeiling(employee: Employee): boolean {
  const ceiling = DEPARTMENTS[employee.department].ceiling;
  // Canonical form of a grant: itself intersected with itself (sorted classes, normalised lists).
  const canon = (g: Grant): string => {
    const one = intersectGrants([g], [g])[0];
    return one ? canonicalJson(one) : "";
  };
  const allowed = new Set(intersectGrants(employee.hands.grants, ceiling).map(canon));
  return employee.hands.grants.every((g) => {
    const c = canon(g);
    return c !== "" && allowed.has(c);
  });
}

export class HumanResources {
  constructor(
    private readonly deps: OrgDeps,
    private readonly roles: RoleRegistry,
    private readonly opts: { teacherRef?: string } = {},
  ) {}

  /**
   * A department head asks for a team. An idle team in the same department whose members cover the
   * needs is reused as is; otherwise HR hires a project manager and the needed roles.
   */
  async formTeam(input: FormTeamInput): Promise<FormTeamResult> {
    const dept = DEPARTMENTS[input.department];
    const wanted = [...new Set([PROJECT_MANAGER, ...input.needs])];
    const roster = rosterOf(input.department);
    for (const r of wanted) {
      if (!roster.includes(r)) fail("invalid-input", `role "${r}" is not part of ${dept.title}`);
      this.roles.require(r);
      if (!this.roles.hireableInto(r, input.department)) {
        fail("invalid-input", `role "${r}" cannot be hired into ${dept.title}`);
      }
    }

    const reusable = this.deps.store.teams
      .list({ department: input.department, status: "active" })
      .find((t) => this.isIdle(t) && this.covers(t, wanted));
    if (reusable) {
      const team = this.deps.store.teams.put({
        ...reusable,
        charterId: input.charterId ?? reusable.charterId,
      });
      logDecision(this.deps, {
        kind: "hr",
        subject: team.id,
        summary: `reused idle team ${team.name}`,
        reasons: [`idle ${dept.title} team already covers ${wanted.join(", ")}`],
        data: {
          charterId: input.charterId ?? null,
          requestedBy: input.requestedBy ?? "department-head",
        },
      });
      await audit(this.deps, "hr.team-reused", team.id, { charterId: input.charterId ?? null });
      return { team, members: this.membersOf(team), reused: true, hired: [] };
    }

    const hired: Employee[] = [];
    let team!: Team;
    this.deps.store.transaction(() => {
      for (const roleId of wanted)
        hired.push(this.hireNow(input.department, this.roles.require(roleId)));
      const lead = hired.find((e) => e.roleId === PROJECT_MANAGER)!;
      const n = this.deps.store.teams.list({ department: input.department }).length + 1;
      team = this.deps.store.teams.put({
        id: this.deps.ids.next("team"),
        department: input.department,
        name: `${dept.teams[0]?.name ?? input.department}-${n}`,
        leadId: lead.id,
        memberIds: hired.map((e) => e.id),
        charterId: input.charterId,
        status: "active",
        createdAt: nowIso(this.deps),
      });
      for (const e of hired) this.deps.store.employees.put({ ...e, teamId: team.id });
      logDecision(this.deps, {
        kind: "hr",
        subject: team.id,
        summary: `hired ${hired.length} for new team ${team.name}`,
        reasons: [`no idle ${dept.title} team covered ${wanted.join(", ")}`],
        data: { roles: wanted, requestedBy: input.requestedBy ?? "department-head" },
      });
    });
    await audit(this.deps, "hr.team-formed", team.id, {
      department: input.department,
      roles: wanted,
    });
    return {
      team,
      members: this.membersOf(team),
      reused: false,
      hired: hired.map((e) => this.deps.store.employees.require(e.id)),
    };
  }

  /** Single hire outside team formation (backfills). */
  async hire(department: DepartmentId, roleId: string): Promise<Employee> {
    const template = this.roles.require(roleId);
    if (!rosterOf(department).includes(roleId) || !this.roles.hireableInto(roleId, department)) {
      fail(
        "invalid-input",
        `role "${roleId}" cannot be hired into ${DEPARTMENTS[department].title}`,
      );
    }
    const e = this.deps.store.transaction(() => this.hireNow(department, template));
    await audit(this.deps, "hr.hired", e.id, { department, roleId });
    return e;
  }

  /** The employee a role template makes: tier teacher, level G0 everywhere, hands within ceiling. */
  private hireNow(department: DepartmentId, template: RoleTemplate): Employee {
    const dept = DEPARTMENTS[department];
    const employee = this.deps.store.employees.put({
      id: this.deps.ids.next("emp"),
      name: this.nextName(),
      roleId: template.id,
      department,
      brain: {
        tier: "teacher",
        teacherRef: this.opts.teacherRef,
        strategyNotesVersion: 0,
        skills: [...template.defaultSkills],
      },
      // Role grants intersected with the ceiling: HR can only narrow, never widen.
      hands: { grants: intersectGrants(template.defaultGrants, dept.ceiling) },
      status: "probation",
      failedReviews: 0,
      hiredAt: nowIso(this.deps),
    });
    const at = nowIso(this.deps);
    for (const task of [...dept.tasks.map((t) => t.id), "general"]) {
      const taskType = `${department}.${task}`;
      this.deps.store.levels.put({
        id: `${employee.id}:${taskType}`,
        employeeId: employee.id,
        taskType,
        level: "G0",
        updatedAt: at,
      });
    }
    return employee;
  }

  /** Graduation level for a task type. Never promoted by org: the learning plane owns that. */
  levelOf(employeeId: Id, taskType: string): GraduationLevel {
    return this.deps.store.levels.get(`${employeeId}:${taskType}`)?.level ?? "G0";
  }

  membersOf(team: Team): Employee[] {
    return team.memberIds
      .map((id) => this.deps.store.employees.get(id))
      .filter((e): e is Employee => !!e && e.status !== "retired");
  }

  /** A review of this employee's work failed. Two failures retire them. */
  async recordFailedReview(employeeId: Id): Promise<RetireResult> {
    const e = this.deps.store.employees.require(employeeId);
    if (e.status === "retired") return { employee: e, retired: true };
    const updated = this.deps.store.employees.put({ ...e, failedReviews: e.failedReviews + 1 });
    if (updated.failedReviews >= MAX_FAILED_REVIEWS) {
      return this.retire(employeeId, `${updated.failedReviews} failed reviews`);
    }
    return { employee: updated, retired: false };
  }

  /** A passed review ends probation. */
  recordPassedReview(employeeId: Id): Employee {
    const e = this.deps.store.employees.require(employeeId);
    return e.status === "probation" ? this.deps.store.employees.put({ ...e, status: "active" }) : e;
  }

  /** Any guardrail breach retires at once; there is no second chance. */
  async recordGuardrailBreach(employeeId: Id, description: string): Promise<RetireResult> {
    await audit(this.deps, "hr.guardrail-breach", employeeId, {
      description: oneLine(description, 200),
    });
    return this.retire(employeeId, `guardrail breach: ${oneLine(description, 120)}`);
  }

  async retire(employeeId: Id, reason: string): Promise<RetireResult> {
    const e = this.deps.store.employees.require(employeeId);
    if (e.status === "retired") return { employee: e, retired: true };
    let replacement: Employee | undefined;
    const retired = this.deps.store.transaction(() => {
      const gone = this.deps.store.employees.put({ ...e, status: "retired" });
      const team = e.teamId ? this.deps.store.teams.get(e.teamId) : undefined;
      if (team && team.status === "active") {
        const remaining = team.memberIds.filter((id) => id !== e.id);
        const wasLead = team.leadId === e.id;
        let next: Team = { ...team, memberIds: remaining };
        try {
          // Backfill the same role so the team keeps working; the new hire starts at G0 too.
          const template = this.roles.require(e.roleId);
          replacement = this.hireNow(e.department, template);
          replacement = this.deps.store.employees.put({ ...replacement, teamId: team.id });
          next = {
            ...next,
            memberIds: [...remaining, replacement.id],
            leadId: wasLead ? replacement.id : team.leadId,
          };
        } catch {
          // No template to backfill from: a team without a lead is dissolved, otherwise it runs short.
          if (wasLead) next = { ...next, status: "dissolved" };
        }
        this.deps.store.teams.put(next);
      }
      logDecision(this.deps, {
        kind: "hr",
        subject: e.id,
        summary: `retired ${e.name} (${e.roleId})`,
        reasons: [reason],
        data: { replacement: replacement?.id ?? null },
      });
      return gone;
    });
    await audit(this.deps, "hr.retired", e.id, { reason, replacement: replacement?.id ?? null });
    return { employee: retired, retired: true, replacement };
  }

  /** The team goes back to idle so another charter can reuse it. */
  releaseTeam(teamId: Id): Team {
    const t = this.deps.store.teams.require(teamId);
    return this.deps.store.teams.put({ ...t, charterId: undefined });
  }

  private isIdle(team: Team): boolean {
    if (!team.charterId) return true;
    const c = this.deps.store.charters.get(team.charterId);
    return !c || c.status === "signed-off" || c.status === "cancelled";
  }

  private covers(team: Team, roleIds: readonly string[]): boolean {
    const members = this.membersOf(team);
    if (!members.some((m) => m.id === team.leadId)) return false;
    const have = new Set(members.map((m) => m.roleId));
    return roleIds.every((r) => have.has(r));
  }

  private nextName(): string {
    const used = new Set(this.deps.store.employees.list().map((e) => e.name));
    const start = this.deps.store.employees.list().length % NAMES.length;
    for (let round = 0; ; round++) {
      for (let i = 0; i < NAMES.length; i++) {
        const base = NAMES[(start + i) % NAMES.length]!;
        const name = round === 0 ? base : `${base} ${round + 1}`;
        if (!used.has(name)) return name;
      }
    }
  }
}
