/**
 * The floor vocabulary the animated console paints from (`hades-vault-dashboard/src/data/casting.ts`).
 *
 * The runtime's department ids are `software-development`, `qa-audit`, `treasury-trading`, …; the
 * console's rooms are `dev`, `qa`, `trading`, …. The console only draws a wing when the boot
 * payload uses the id it knows, so the projection translates. Names, short labels, charters,
 * geometry and hues are the console's own fixed art direction, not company state: the only thing
 * this table supplies is the room a real department sits in.
 *
 * If the console changes its floor plan, this table changes with it. Nothing else in the runtime
 * refers to these strings.
 */
import type { Department, DeptStatus, Id } from "./events";

export interface ConsoleDeptSpec extends Omit<Department, "status" | "headSeatId"> {
  /** matches the runtime's DepartmentId, after `ORG_TO_CONSOLE` */
  orgId: string;
}

export const CONSOLE_DEPARTMENTS: readonly ConsoleDeptSpec[] = [
  {
    id: "exec",
    orgId: "executive",
    name: "Executive Office",
    short: "EXECUTIVE",
    wave: 1,
    charter: "Intake, charters, routing and portfolio control",
    x: 556,
    y: 30,
    w: 488,
    h: 176,
    hue: 74,
  },
  {
    id: "dev",
    orgId: "software-development",
    name: "Software Development",
    short: "ENGINEERING",
    wave: 1,
    charter: "Build and maintain software; draft PRs only",
    x: 40,
    y: 240,
    w: 350,
    h: 234,
    hue: 88,
  },
  {
    id: "rnd",
    orgId: "research-development",
    name: "Research & Development",
    short: "R&D",
    wave: 1,
    charter: "Cited research, proofs of concept, skill evaluation",
    x: 430,
    y: 240,
    w: 350,
    h: 234,
    hue: 190,
  },
  {
    id: "hr",
    orgId: "hr",
    name: "People & Academy",
    short: "HR",
    wave: 1,
    charter: "Role catalog, staffing, evaluation, learning loop",
    x: 820,
    y: 240,
    w: 350,
    h: 234,
    hue: 320,
  },
  {
    id: "ops",
    orgId: "ops",
    name: "Operations",
    short: "OPS",
    wave: 2,
    charter: "Release, platform, SRE and incident response",
    x: 1210,
    y: 240,
    w: 350,
    h: 234,
    hue: 208,
  },
  {
    id: "security",
    orgId: "security",
    name: "Security",
    short: "SECURITY",
    wave: 2,
    charter: "AppSec, red team, detection; can veto releases",
    x: 40,
    y: 506,
    w: 350,
    h: 234,
    hue: 8,
  },
  {
    id: "finance",
    orgId: "finance",
    name: "Finance",
    short: "FINANCE",
    wave: 2,
    charter: "Books, invoices, FP&A and spend control; drafts payments",
    x: 430,
    y: 506,
    w: 350,
    h: 234,
    hue: 44,
  },
  {
    id: "qa",
    orgId: "qa-audit",
    name: "QA & Internal Audit",
    short: "QA / AUDIT",
    wave: 2,
    charter: "Deterministic vault checks the core cannot change",
    x: 820,
    y: 506,
    w: 350,
    h: 234,
    hue: 260,
  },
  {
    id: "data",
    orgId: "data",
    name: "Data & Analytics",
    short: "DATA",
    wave: 2,
    charter: "Read-only analytics and data quality",
    x: 1210,
    y: 506,
    w: 350,
    h: 234,
    hue: 168,
  },
  {
    id: "marketing",
    orgId: "marketing",
    name: "Marketing",
    short: "MARKETING",
    wave: 3,
    charter: "Content, listening and campaigns; opt-in lists only",
    x: 40,
    y: 772,
    w: 350,
    h: 234,
    hue: 292,
  },
  {
    id: "legal",
    orgId: "legal-compliance",
    name: "Legal & Compliance",
    short: "LEGAL",
    wave: 3,
    charter: "Provider terms, consent, licence and trading compliance",
    x: 430,
    y: 772,
    w: 350,
    h: 234,
    hue: 32,
  },
  {
    id: "trading",
    orgId: "treasury-trading",
    name: "Treasury & Trading",
    short: "TRADING",
    wave: 3,
    charter: "Paper desk only until every live gate passes",
    x: 820,
    y: 772,
    w: 350,
    h: 234,
    hue: 130,
  },
  {
    id: "sales",
    orgId: "sales-support",
    name: "Sales & Support",
    short: "SALES",
    wave: 3,
    charter: "Inbound tickets and account management, once a product exists",
    x: 1210,
    y: 772,
    w: 350,
    h: 234,
    hue: 220,
  },
];

const BY_ORG = new Map(CONSOLE_DEPARTMENTS.map((d) => [d.orgId, d]));
const BY_ID = new Map(CONSOLE_DEPARTMENTS.map((d) => [d.id, d]));
const FALLBACK = BY_ID.get("exec") as ConsoleDeptSpec;

/** The console room for a runtime department id; unknown ids are never invented, they go to exec. */
export const consoleDeptId = (orgId: string): Id => BY_ORG.get(orgId)?.id ?? "exec";

export const consoleDept = (id: Id): ConsoleDeptSpec | undefined => BY_ID.get(id);

/**
 * A room's status is derived, not stored: a department with people is live; an empty one is
 * staffing in wave 1, gated in wave 2 and still planned in wave 3. That is the same progression the
 * org's own department definitions describe, and it lets a company that has hired nobody still
 * paint its floor honestly.
 */
export const deptStatus = (wave: 1 | 2 | 3, occupied: boolean): DeptStatus => {
  if (occupied) return "live";
  if (wave === 1) return "staffing";
  if (wave === 2) return "gated";
  return "planned";
};

/** World-space centre of a room, for `fx` sparks and alerts. */
export const roomCentre = (deptId: Id): { x: number; y: number } => {
  const room = BY_ID.get(deptId) ?? FALLBACK;
  return { x: room.x + room.w / 2, y: room.y + room.h / 2 };
};
