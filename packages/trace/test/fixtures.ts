/** Real-shaped company rows for the trace tests. Everything goes through the store's schemas. */
import type {
  ApprovalCard,
  BudgetEnvelope,
  Charter,
  Employee,
  Goal,
  Money,
  Team,
} from "@hades/schemas";
import type { LevelRecord, OrgTicket, SopRunState } from "@hades/org";
import type { OrgTables } from "../src/projection";

export const T0 = "2026-12-03T09:00:00.000Z";
export const T1 = "2026-12-03T10:00:00.000Z";

export const money = (dollars: number): Money => ({
  amountMinor: String(Math.round(dollars * 1_000_000)),
  currency: "USD",
  scale: 6,
});

export const employee = (
  id: string,
  department: Employee["department"],
  over: Partial<Employee> = {},
): Employee => ({
  id,
  name: id.replace(/[_-]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
  roleId: "engineer",
  department,
  brain: { tier: "own", strategyNotesVersion: 0, skills: ["git"] },
  hands: { grants: [] },
  status: "active",
  failedReviews: 0,
  hiredAt: T0,
  ...over,
});

export const goal = (id: string, over: Partial<Goal> = {}): Goal => ({
  id,
  text: "Fix the failing lint errors",
  source: "console",
  status: "active",
  taint: { tainted: false, sources: [] },
  createdAt: T0,
  ...over,
});

export const charter = (id: string, goalId: string, over: Partial<Charter> = {}): Charter => ({
  id,
  goalId,
  title: "Ship the lint fix",
  objectives: ["fix the lint errors"],
  constraints: [],
  successCriteria: ["ci is green"],
  priority: 2,
  budget: money(50),
  leadDepartment: "software-development",
  supportingDepartments: [],
  status: "active",
  ...over,
});

export const ticket = (
  id: string,
  charterId: string,
  over: Partial<OrgTicket> = {},
): OrgTicket => ({
  id,
  charterId,
  title: "Fix lint in the parser",
  description: "Make the parser pass the lint gate.",
  department: "software-development",
  taskType: "software-development.lint-fix",
  stage: "build",
  status: "in-progress",
  dependsOn: [],
  acceptance: ["lint passes"],
  evidence: [],
  fixRounds: 0,
  actionClasses: [],
  createdAt: T0,
  updatedAt: T1,
  ...over,
});

export const run = (ticketId: string, over: Partial<SopRunState> = {}): SopRunState => ({
  id: ticketId,
  ticketId,
  charterId: "charter_1",
  teamId: "team_1",
  stage: "build",
  status: "running",
  rev: 1,
  fixRounds: 0,
  findings: [],
  approvedCardIds: [],
  taint: { tainted: false, sources: [] },
  history: [
    {
      stage: "brief",
      outcome: "pass",
      employeeId: "emp_dev",
      summary: "briefed",
      evidenceKinds: [],
      evidenceRefs: [],
      costMicros: 500_000,
      lessons: [],
      at: T0,
    },
  ],
  updatedAt: T1,
  ...over,
});

export const budget = (
  id: string,
  scope: BudgetEnvelope["scope"],
  allocated: number,
  spent: number,
  period = "2026-12",
): BudgetEnvelope => ({
  id,
  scope,
  period,
  allocated: money(allocated),
  spent: money(spent),
  movedNetMinor: "0",
});

export const emptyTables = (): OrgTables => ({
  goals: [],
  charters: [],
  tickets: [],
  employees: [],
  teams: [],
  budgets: [],
  sopRuns: [],
  levels: [],
});

/** One active charter, two seats, two tickets, one started run, two envelopes in the newest period. */
export const busyTables = (): OrgTables => {
  const dev = employee("emp_dev", "software-development");
  const qa = employee("emp_qa", "qa-audit", {
    roleId: "reviewer",
    brain: { tier: "teacher", strategyNotesVersion: 0, skills: ["git", "review"] },
  });
  const team: Team = {
    id: "team_1",
    department: "software-development",
    name: "Core",
    leadId: "emp_dev",
    memberIds: ["emp_dev", "emp_qa"],
    charterId: "charter_1",
    status: "active",
    createdAt: T0,
  };
  const level: LevelRecord = {
    id: "lvl_1",
    employeeId: "emp_dev",
    taskType: "software-development.lint-fix",
    level: "G2",
    updatedAt: T1,
  };
  return {
    goals: [goal("goal_1")],
    charters: [charter("charter_1", "goal_1")],
    tickets: [
      ticket("ticket_1", "charter_1", { assigneeId: "emp_dev" }),
      ticket("ticket_2", "charter_1", {
        title: "Write the regression test",
        taskType: "software-development.test",
        status: "open",
        stage: "plan",
      }),
    ],
    employees: [dev, qa],
    teams: [team],
    budgets: [
      budget("env_company", "company", 100, 12),
      budget("env_dev", "software-development", 60, 9),
      budget("env_old", "software-development", 40, 40, "2026-11"),
    ],
    sopRuns: [run("ticket_1")],
    levels: [level],
  };
};

export const approvalCard = (over: Partial<ApprovalCard> = {}): ApprovalCard => ({
  id: "card_1",
  kind: "reserved-action",
  actionClass: "money",
  title: "Buy the example.com domain",
  summary: "The marketing skill asks to buy example.com for 12.50 USD.",
  facts: { usd: "12.50", department: "marketing", employee: "emp_mkt" },
  tool: "buy-domain",
  requestedBy: "emp_mkt",
  requires: { stepUp: true, secondApprover: false },
  status: "pending",
  createdAt: T0,
  expiresAt: "2026-12-04T09:00:00.000Z",
  ...over,
});
