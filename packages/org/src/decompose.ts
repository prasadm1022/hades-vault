import type { ActionClass, Charter, DepartmentId, Goal } from "@hades/schemas";
import { RESERVED_CLASSES } from "@hades/schemas";
import { audit, nowIso, type OrgDeps } from "./context";
import { DEPARTMENTS, VETO_HOLDERS, taskTypeFor } from "./departments";
import { fail } from "./errors";
import type { OrgTicket, TicketContract } from "./model";
import { oneLine } from "./text";

/** At most this many objectives become tickets; more means the charter should be split. */
export const MAX_TICKETS_PER_DEPARTMENT = 5;

export interface TicketPlan {
  department: DepartmentId;
  title: string;
  description: string;
  taskType: string;
  /** Indices of earlier plans. Always smaller than this plan's own index: acyclic by construction. */
  dependsOn: number[];
  acceptance: string[];
  actionClasses: ActionClass[];
  contract?: TicketContract;
}

const KEYWORD_CLASSES: [ActionClass, RegExp][] = [
  ["publish", /\b(publish|announce|newsletter|blog post|press release)\b/i],
  ["money", /\b(pay|payment|invoice|refund|transfer|wire)\b/i],
  ["trading", /\b(trade|trading)\b/i],
  ["credential", /\b(password|credential|api key|access token|secret)\b/i],
  ["cloud-resource", /\b(deploy|provision|cloud|bucket|virtual machine)\b/i],
  ["irreversible", /\b(delete|drop|destroy|purge|wipe|force[- ]push)\b/i],
];

/**
 * Classes the work may need, so reserved ones can be planned for. Non-reserved classes the
 * department can hold are always included; a reserved class appears only when the text suggests
 * it and the department ceiling could ever hold it. This is planning information: the token
 * still needs an approved card for every reserved use.
 */
export function inferActionClasses(text: string, department: DepartmentId): ActionClass[] {
  const ceiling = new Set(DEPARTMENTS[department].ceiling.flatMap((g) => g.classes));
  const out = new Set<ActionClass>();
  for (const c of ceiling) if (!RESERVED_CLASSES.includes(c)) out.add(c);
  for (const [cls, re] of KEYWORD_CLASSES) if (ceiling.has(cls) && re.test(text)) out.add(cls);
  if (out.size === 0) out.add("read");
  return [...out].sort();
}

export function planTickets(charter: Charter): TicketPlan[] {
  const lead = DEPARTMENTS[charter.leadDepartment];
  const plans: TicketPlan[] = [];
  const supporting = charter.supportingDepartments.filter((d) => d !== charter.leadDepartment);
  const providers = supporting.filter((d) => !VETO_HOLDERS.includes(d));
  const reviewers = supporting.filter((d) => VETO_HOLDERS.includes(d));
  const criteria = charter.successCriteria
    .slice(0, 2)
    .map((c) => `Charter criterion holds: ${oneLine(c, 160)}`);
  const context = [charter.title, ...charter.objectives].join(" ");

  // 1. Providers first: departments that hand the lead something it needs.
  const providerIdx: number[] = [];
  for (const dept of providers) {
    const d = DEPARTMENTS[dept];
    const deliverable = `${d.title} input needed by ${lead.title} for "${oneLine(charter.title, 80)}"`;
    providerIdx.push(plans.length);
    plans.push({
      department: dept,
      title: `${d.title}: input for ${oneLine(charter.title, 60)}`,
      description: `Provide what ${lead.title} needs for this charter. Charter ${charter.id}.`,
      taskType: taskTypeFor(dept, context),
      dependsOn: [],
      acceptance: [`The deliverable exists: ${deliverable}`, ...criteria.slice(0, 1)],
      actionClasses: inferActionClasses(context, dept),
      contract: { provider: dept, consumer: charter.leadDepartment, deliverable },
    });
  }

  // 2. The lead's own work: one ticket per objective, in order, each after the previous one.
  const leadIdx: number[] = [];
  charter.objectives.slice(0, MAX_TICKETS_PER_DEPARTMENT).forEach((objective, i) => {
    const prev = leadIdx[i - 1];
    leadIdx.push(plans.length);
    plans.push({
      department: charter.leadDepartment,
      title: oneLine(objective, 90),
      description: `Objective ${i + 1} of charter ${charter.id}: ${oneLine(objective, 300)}`,
      taskType: taskTypeFor(charter.leadDepartment, objective),
      dependsOn: i === 0 ? [...providerIdx] : prev === undefined ? [] : [prev],
      acceptance: [`Objective is met: ${oneLine(objective, 160)}`, ...criteria],
      actionClasses: inferActionClasses(objective, charter.leadDepartment),
    });
  });

  // 3. Reviewers last: veto-holding departments look at everything the lead produced.
  for (const dept of reviewers) {
    const d = DEPARTMENTS[dept];
    const deliverable = `${lead.title} output for ${d.title} review of "${oneLine(charter.title, 80)}"`;
    plans.push({
      department: dept,
      title: `${d.title}: review ${oneLine(charter.title, 60)}`,
      description: `Review the lead department's output for this charter. You may veto. Charter ${charter.id}.`,
      taskType: taskTypeFor(dept, "review audit check"),
      dependsOn: [...leadIdx],
      acceptance: [
        `${d.title} has reviewed: ${deliverable}`,
        "Any concern is recorded as a veto with its reason.",
      ],
      actionClasses: inferActionClasses("review", dept),
      contract: { provider: charter.leadDepartment, consumer: dept, deliverable },
    });
  }
  return plans;
}

/** Throws if the plans reference themselves, a later plan or a missing one. */
export function assertPlansAcyclic(plans: readonly Pick<TicketPlan, "dependsOn">[]): void {
  plans.forEach((p, i) => {
    for (const d of p.dependsOn) {
      if (!Number.isInteger(d) || d < 0 || d >= i)
        fail("invalid-input", `plan ${i} depends on ${d}`);
    }
  });
}

/** Cycle check on stored tickets (a defence for tickets loaded from disk). */
export function findCycle(
  tickets: readonly Pick<OrgTicket, "id" | "dependsOn">[],
): string[] | undefined {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visit = (id: string): string[] | undefined => {
    if (state.get(id) === 2) return undefined;
    if (state.get(id) === 1) return [...stack.slice(stack.indexOf(id)), id];
    state.set(id, 1);
    stack.push(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      const c = byId.get(dep) ? visit(dep) : undefined;
      if (c) return c;
    }
    stack.pop();
    state.set(id, 2);
    return undefined;
  };
  for (const t of tickets) {
    const c = visit(t.id);
    if (c) return c;
  }
  return undefined;
}

/**
 * Every ticket that depends on another department's ticket must be covered by a contract naming
 * the pair, and every ticket outside the lead department carries one.
 */
export function validateContracts(
  tickets: readonly OrgTicket[],
  leadDepartment: DepartmentId,
): string[] {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const problems: string[] = [];
  for (const t of tickets) {
    if (t.department !== leadDepartment && !t.contract)
      problems.push(`${t.id}: crosses departments without a contract`);
    if (t.contract) {
      const c = t.contract;
      if (!c.deliverable.trim()) problems.push(`${t.id}: contract has no deliverable`);
      if (c.provider === c.consumer) problems.push(`${t.id}: contract provider equals consumer`);
      if (c.provider !== t.department && c.consumer !== t.department) {
        problems.push(`${t.id}: contract names neither side as this ticket's department`);
      }
    }
    for (const depId of t.dependsOn) {
      const dep = byId.get(depId);
      if (!dep || dep.department === t.department) continue;
      // Provider tickets carry the contract (dep side), reviewer tickets carry their own (t side).
      const covered =
        (dep.contract?.provider === dep.department && dep.contract.consumer === t.department) ||
        (t.contract?.provider === dep.department && t.contract.consumer === t.department);
      if (!covered)
        problems.push(
          `${t.id}: depends on ${depId} across departments without a matching contract`,
        );
    }
  }
  return problems;
}

/** Break a confirmed, active charter into stored tickets. Refuses a second decomposition. */
export async function decomposeCharter(
  deps: OrgDeps,
  charter: Charter,
  goal: Goal,
): Promise<OrgTicket[]> {
  if (charter.status !== "active" || goal.status !== "active") {
    fail("invalid-state", `charter ${charter.id} must be active to decompose`);
  }
  if (deps.store.tickets.list({ charterId: charter.id }).length > 0) {
    fail("invalid-state", `charter ${charter.id} already has tickets`);
  }
  const plans = planTickets(charter);
  assertPlansAcyclic(plans);
  const now = nowIso(deps);
  const ids = plans.map(() => deps.ids.next("tk"));
  const tickets: OrgTicket[] = plans.map((p, i) => ({
    id: ids[i]!,
    charterId: charter.id,
    title: p.title,
    description: p.description,
    department: p.department,
    taskType: p.taskType,
    stage: "brief",
    status: "open",
    dependsOn: p.dependsOn.map((d) => ids[d]!),
    acceptance: p.acceptance,
    evidence: [],
    fixRounds: 0,
    actionClasses: p.actionClasses,
    contract: p.contract,
    createdAt: now,
    updatedAt: now,
  }));
  const problems = validateContracts(tickets, charter.leadDepartment);
  if (problems.length || findCycle(tickets))
    fail("invalid-state", `decomposition invalid: ${problems.join("; ")}`);
  deps.store.transaction(() => {
    for (const t of tickets) deps.store.tickets.put(t);
  });
  await audit(deps, "charter.decomposed", charter.id, { tickets: tickets.length });
  return tickets;
}
