import {
  RESERVED_CLASSES,
  type ActionClass,
  type DepartmentId,
  type Employee,
  type Grant,
  type Id,
  type RunBudget,
  type Taint,
  type Team,
  type TokenRequest,
} from "@hades/schemas";
import { DEPARTMENTS } from "./departments";
import { fail } from "./errors";
import { intersectGrants } from "./grants";
import type { OrgTicket } from "./model";

export const DEFAULT_TOKEN_TTL_SECONDS = 900;
export const MAX_TOKEN_TTL_SECONDS = 3600;

export interface BuildTokenInput {
  runId: Id;
  employee: Employee;
  team: Team;
  /** The team's current members; their pooled hands form the team layer. */
  teamMembers: readonly Employee[];
  ticket: Pick<OrgTicket, "id" | "department" | "actionClasses">;
  department: DepartmentId;
  /** What the skill in use asks for. Intersected with the employee's hands, never added to them. */
  skillLayer?: readonly Grant[];
  taint: Taint;
  budget?: RunBudget;
  ttlSeconds?: number;
}

const withoutReserved = (layer: readonly Grant[]): Grant[] =>
  layer
    .map((g) => ({ ...g, classes: g.classes.filter((c) => !RESERVED_CLASSES.includes(c)) }))
    .filter((g) => g.classes.length > 0);

/**
 * Layers for a run, in the order the plan lists them: employee hands, optional skill layer, team,
 * ticket, department ceiling. Each layer is already narrowed against what it may not exceed (the
 * skill layer against the employee, the employee and team against the ceiling), so a token issuer
 * that intersects them gets nothing wider, and one that made a mistake still cannot widen past
 * the employee. A tainted run carries no reserved class in any layer (vaultd strips them too).
 */
export function buildTokenRequest(input: BuildTokenInput): TokenRequest {
  const { employee, team, ticket } = input;
  if (employee.status === "retired") fail("employee-inactive", `${employee.id} is retired`);
  if (employee.department !== input.department || ticket.department !== input.department) {
    fail("invalid-input", "employee, ticket and department must agree");
  }
  if (
    team.department !== input.department ||
    team.status !== "active" ||
    !team.memberIds.includes(employee.id)
  ) {
    fail("not-team-member", `${employee.id} is not on active team ${team.id}`);
  }
  const ceiling = DEPARTMENTS[input.department].ceiling;

  const employeeLayer = intersectGrants(employee.hands.grants, ceiling);
  const skillLayer = input.skillLayer
    ? intersectGrants(input.skillLayer, employeeLayer)
    : undefined;
  const pooled = input.teamMembers
    .filter((m) => m.status !== "retired" && team.memberIds.includes(m.id))
    .flatMap((m) => m.hands.grants);
  const teamLayer = intersectGrants(pooled, ceiling);
  // The ticket can only use the classes its work was planned for, plus reading and local writes.
  const classes = [
    ...new Set<ActionClass>(["read", "write-local", ...ticket.actionClasses]),
  ].sort();
  const ticketLayer: Grant[] = [{ tool: "*", classes, constraints: {} }];
  const layers: Grant[][] = [employeeLayer];
  if (skillLayer) layers.push(skillLayer);
  layers.push(
    teamLayer,
    ticketLayer,
    ceiling.map((g) => ({ ...g })),
  );

  // A non-number (NaN, Infinity) from a bad config falls back to the default rather than leaking
  // into a token's expiry.
  const wanted =
    input.ttlSeconds !== undefined && Number.isFinite(input.ttlSeconds)
      ? Math.floor(input.ttlSeconds)
      : DEFAULT_TOKEN_TTL_SECONDS;
  const ttl = Math.min(Math.max(wanted, 30), MAX_TOKEN_TTL_SECONDS);
  return {
    runId: input.runId,
    employeeId: employee.id,
    ticketId: ticket.id,
    layers: input.taint.tainted ? layers.map(withoutReserved) : layers,
    budget: input.budget,
    // Taint from the goal source is passed through unchanged; only a human clears it.
    taint: { tainted: input.taint.tainted, sources: [...input.taint.sources] },
    ttlSeconds: ttl,
  };
}
