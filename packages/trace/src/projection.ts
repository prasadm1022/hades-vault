/**
 * Projection from the company's own tables to the dashboard's boot payload.
 *
 * Nothing here is invented. Every department is one of the floor's fixed rooms, every seat is a
 * real employee, every ticket is an `org_tickets` row, every envelope is a budget row for the
 * current period, and every number is derived from the SOP history the runtime actually wrote.
 * A company that has never worked projects to thirteen empty rooms and an empty floor: that is a
 * booted company, and it is honest.
 *
 * This module reads no database itself. It takes plain arrays (or the `OrgStore` interface, which
 * `tablesFromStore` drains) so it can be tested against a `MemoryOrgStore` and so the projection
 * cannot accidentally write.
 */
import type {
  Employee,
  Goal as OrgGoal,
  Charter,
  BudgetEnvelope,
  Money,
  Team,
} from "@hades/schemas";
import type { LevelRecord, OrgStore, OrgTicket, SopRunState } from "@hades/org";
import {
  CONSOLE_DEPARTMENTS,
  consoleDept,
  consoleDeptId,
  deptStatus,
  roomCentre,
} from "./departments";
import type {
  CompanyBoot,
  DailyPoint,
  Department,
  Envelope,
  Goal,
  GoalState,
  Project,
  Seat,
  SeatStatus,
  TaskType,
  Ticket,
  TicketKind,
  TicketState,
  Tier,
} from "./events";

export interface OrgTables {
  goals: readonly OrgGoal[];
  charters: readonly Charter[];
  tickets: readonly OrgTicket[];
  employees: readonly Employee[];
  teams: readonly Team[];
  budgets: readonly BudgetEnvelope[];
  sopRuns: readonly SopRunState[];
  levels: readonly LevelRecord[];
}

/** Read every collection the projection needs. Collections are validated on read by the store. */
export const tablesFromStore = (store: OrgStore): OrgTables => ({
  goals: store.goals.list(),
  charters: store.charters.list(),
  tickets: store.tickets.list(),
  employees: store.employees.list(),
  teams: store.teams.list(),
  budgets: store.budgets.list(),
  sopRuns: store.sopRuns.list(),
  levels: store.levels.list(),
});

const DAY_MS = 86_400_000;
const TERMINAL_TICKET = new Set(["done", "cancelled"]);

/** FNV-1a: a stable avatar seed from an id, so a seat looks the same on every boot. */
const seedOf = (id: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % 100_000;
};

const titleCase = (s: string): string =>
  s
    .replace(/[-_.]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());

/** Dollars from a `Money` value, whatever its scale. Integers never become floats in storage. */
export const toUsd = (m: Money | undefined): number => {
  if (!m) return 0;
  const minor = Number(m.amountMinor);
  return Number.isFinite(minor) ? minor / 10 ** m.scale : 0;
};

/** 1 (highest) … 5 (lowest) becomes the console's 0 … 3. */
const priorityOf = (charter: Charter | undefined): 0 | 1 | 2 | 3 => {
  const p = charter?.priority ?? 3;
  if (p <= 1) return 0;
  if (p === 2) return 1;
  if (p === 3) return 2;
  return 3;
};

const tierOf = (levels: readonly LevelRecord[]): Tier => {
  let best = 0;
  for (const l of levels) {
    const n = Number(l.level.slice(1));
    if (Number.isFinite(n) && n > best) best = Math.min(n, 3);
  }
  return `G${best}` as Tier;
};

const ticketState = (
  t: OrgTicket,
  run: SopRunState | undefined,
  charter: Charter | undefined,
): TicketState => {
  if (t.status === "cancelled") return "cancelled";
  if (t.status === "done") return "done";
  if (run) {
    switch (run.status) {
      case "awaiting-approval":
        return "awaiting_approval";
      case "awaiting-budget":
        return "blocked";
      case "blocked-veto":
      case "escalated":
        return "escalated";
      case "completed":
        return "done";
      case "running":
        return t.status === "in-review" ? "in_review" : "in_progress";
      case "ready":
        return t.status === "in-review" ? "in_review" : "ready";
    }
  }
  switch (t.status) {
    case "in-review":
      return "in_review";
    case "blocked":
      return "blocked";
    case "in-progress":
      return "in_progress";
    default:
      return charter?.status === "draft" ? "draft" : "ready";
  }
};

const ticketKind = (t: OrgTicket, hasChildren: boolean): TicketKind => {
  if (hasChildren) return "epic";
  const words = `${t.taskType} ${t.title}`.toLowerCase();
  if (/retro/.test(words)) return "retro";
  if (/review|verify|verification|audit/.test(words)) return "review";
  if (/escalat/.test(words)) return "escalation";
  if (/contract|handoff/.test(words)) return "contract";
  if (/staff|hire|hiring|team-/.test(words)) return "staffing";
  return "task";
};

const projectState = (charter: Charter | undefined): GoalState => {
  switch (charter?.status) {
    case "draft":
      return "draft";
    case "signed-off":
      return "done";
    case "cancelled":
      return "done";
    case "confirmed":
    case "active":
      return "active";
    default:
      return "draft";
  }
};

const dayKey = (ms: number): string => new Date(ms).toISOString().slice(5, 10);
const utcDay = (ms: number): number =>
  Date.UTC(new Date(ms).getUTCFullYear(), new Date(ms).getUTCMonth(), new Date(ms).getUTCDate());

interface SeatStats {
  runs: number;
  passes: number;
  costMicros: number;
  teacherRuns: number;
}

/**
 * One immutable read of the company, with the lookups the projection and the delta watcher both
 * need. Construct it from a fresh snapshot of the tables; a long-lived one would serve stale
 * departments.
 */
export class Projection {
  private readonly employees: Employee[];
  private readonly charters: Map<string, Charter>;
  private readonly ticketRows: OrgTicket[];
  private readonly runs: Map<string, SopRunState>;
  private readonly levelsByEmployee: Map<string, LevelRecord[]>;
  private readonly teams: Team[];
  private readonly stats: Map<string, SeatStats>;
  private readonly ticketsByCharter: Map<string, OrgTicket[]>;

  constructor(readonly tables: OrgTables) {
    this.employees = tables.employees.filter((e) => e.status !== "retired");
    this.charters = new Map(tables.charters.map((c) => [c.id, c]));
    this.ticketRows = [...tables.tickets];
    this.runs = new Map(tables.sopRuns.map((r) => [r.ticketId, r]));
    this.teams = tables.teams.filter((t) => t.status === "active");

    this.levelsByEmployee = new Map();
    for (const l of tables.levels) {
      const list = this.levelsByEmployee.get(l.employeeId) ?? [];
      list.push(l);
      this.levelsByEmployee.set(l.employeeId, list);
    }

    this.ticketsByCharter = new Map();
    for (const t of this.ticketRows) {
      const list = this.ticketsByCharter.get(t.charterId) ?? [];
      list.push(t);
      this.ticketsByCharter.set(t.charterId, list);
    }

    this.stats = new Map();
    for (const e of this.employees)
      this.stats.set(e.id, { runs: 0, passes: 0, costMicros: 0, teacherRuns: 0 });
    for (const run of tables.sopRuns) {
      for (const h of run.history) {
        if (!h.employeeId) continue;
        const stat = this.stats.get(h.employeeId);
        if (!stat) continue;
        stat.runs += 1;
        if (h.outcome === "pass") stat.passes += 1;
        stat.costMicros += h.costMicros;
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * Departments and seats
   * ------------------------------------------------------------------ */

  departments(): Department[] {
    return CONSOLE_DEPARTMENTS.map((spec) => {
      const seats = this.employees.filter((e) => consoleDeptId(e.department) === spec.id);
      const lead = this.teams.find((t) => t.department === spec.orgId)?.leadId;
      const head = seats.find((s) => s.id === lead) ?? seats[0];
      return {
        id: spec.id,
        name: spec.name,
        short: spec.short,
        wave: spec.wave,
        status: deptStatus(spec.wave, seats.length > 0),
        charter: spec.charter,
        x: spec.x,
        y: spec.y,
        w: spec.w,
        h: spec.h,
        hue: spec.hue,
        ...(head ? { headSeatId: head.id } : {}),
      };
    });
  }

  /** The ticket this seat is actually on, if any: assigned and not closed, newest first. */
  private currentTicket(employeeId: string): OrgTicket | undefined {
    return this.ticketRows
      .filter((t) => t.assigneeId === employeeId && !TERMINAL_TICKET.has(t.status))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
  }

  seatStatus(employee: Employee): SeatStatus {
    const ticket = this.currentTicket(employee.id);
    const run = ticket ? this.runs.get(ticket.id) : undefined;
    if (run?.status === "awaiting-approval") return "awaiting_approval";
    if (
      run?.status === "awaiting-budget" ||
      run?.status === "blocked-veto" ||
      run?.status === "escalated"
    ) {
      return "blocked";
    }
    if (ticket?.status === "in-review" || (run?.status === "running" && run.stage === "review")) {
      return "reviewing";
    }
    if (ticket?.status === "in-progress" || run?.status === "running") return "working";
    return "idle";
  }

  seat(employee: Employee): Seat {
    const ticket = this.currentTicket(employee.id);
    const run = ticket ? this.runs.get(ticket.id) : undefined;
    const stat = this.stats.get(employee.id) ?? {
      runs: 0,
      passes: 0,
      costMicros: 0,
      teacherRuns: 0,
    };
    const status = this.seatStatus(employee);
    const since = ticket ? Date.parse(ticket.updatedAt) : Date.parse(employee.hiredAt) || 0;
    const activity =
      status === "awaiting_approval"
        ? "waiting for an approval"
        : status === "blocked"
          ? "blocked"
          : status === "reviewing"
            ? "reviewing a handoff"
            : status === "working"
              ? `stage: ${run?.stage ?? ticket?.stage ?? "work"}`
              : undefined;
    return {
      id: employee.id,
      codename: employee.name,
      roleId: employee.roleId,
      roleLabel: titleCase(employee.roleId).toUpperCase(),
      deptId: consoleDeptId(employee.department),
      avatarSeed: seedOf(employee.id),
      tier: tierOf(this.levelsByEmployee.get(employee.id) ?? []),
      brain: employee.brain.tier,
      status,
      ...(ticket && status !== "idle" ? { currentTicketId: ticket.id } : {}),
      ...(activity ? { activity } : {}),
      since: Number.isFinite(since) ? since : 0,
      runs: stat.runs,
      passRate: stat.runs ? stat.passes / stat.runs : 0,
      costPerRun: stat.runs ? stat.costMicros / stat.runs / 1e6 : 0,
      violations: employee.failedReviews,
      skills: [...employee.brain.skills],
      standing: employee.status === "active",
    };
  }

  seats(): Seat[] {
    return this.employees.map((e) => this.seat(e));
  }

  /* ------------------------------------------------------------------ *
   * Work
   * ------------------------------------------------------------------ */

  ticket(t: OrgTicket): Ticket {
    const run = this.runs.get(t.id);
    const charter = this.charters.get(t.charterId);
    const children =
      this.ticketsByCharter.get(t.charterId)?.some((x) => x.parentId === t.id) ?? false;
    return {
      id: t.id,
      projectId: `proj_${t.charterId}`,
      deptId: consoleDeptId(t.department),
      kind: ticketKind(t, children),
      title: t.title,
      state: ticketState(t, run, charter),
      ...(t.assigneeId ? { assignee: t.assigneeId } : {}),
      priority: priorityOf(charter),
      attempt: run?.fixRounds ?? t.fixRounds,
      evidence: t.evidence.length > 0,
      costUsd: (run?.history.reduce((n, h) => n + h.costMicros, 0) ?? 0) / 1e6,
      createdAt: Date.parse(t.createdAt) || 0,
      updatedAt: Date.parse(t.updatedAt) || 0,
    };
  }

  tickets(): Ticket[] {
    return this.ticketRows.map((t) => this.ticket(t));
  }

  projects(): Project[] {
    return this.tables.charters.map((charter) => {
      const room = consoleDept(consoleDeptId(charter.leadDepartment));
      const list = this.ticketsByCharter.get(charter.id) ?? [];
      const done = list.filter((t) => this.ticket(t).state === "done").length;
      return {
        id: `proj_${charter.id}`,
        goalId: charter.goalId,
        deptId: consoleDeptId(charter.leadDepartment),
        title: charter.title,
        state: projectState(charter),
        progress: list.length ? done / list.length : 0,
        hue: room?.hue ?? 74,
        ticketIds: list.map((t) => t.id),
      };
    });
  }

  goals(now: Date): Goal[] {
    return this.tables.goals.map((goal) => {
      const charters = this.tables.charters.filter((c) => c.goalId === goal.id);
      const lead = charters[0];
      const tickets = charters.flatMap((c) => this.ticketsByCharter.get(c.id) ?? []);
      const done = tickets.filter((t) => this.ticket(t).state === "done").length;
      const spentMicros = tickets.reduce(
        (n, t) => n + (this.runs.get(t.id)?.history.reduce((m, h) => m + h.costMicros, 0) ?? 0),
        0,
      );
      const budgetUsd = toUsd(lead?.budget);
      const spentUsd = spentMicros / 1e6;
      const deadline = lead?.deadline ? Date.parse(lead.deadline) : 0;
      const active = goal.status === "active" || goal.status === "confirmed";
      const risk =
        active &&
        ((budgetUsd > 0 && spentUsd > budgetUsd * 0.9) ||
          (deadline > 0 && now.getTime() > deadline));
      const state: GoalState =
        goal.status === "completed" || goal.status === "cancelled"
          ? "done"
          : !active
            ? "draft"
            : risk
              ? "at_risk"
              : "active";
      return {
        id: goal.id,
        title: lead?.title ?? goal.text,
        charter: lead ? lead.objectives.join("; ") : goal.text,
        priority: priorityOf(lead),
        state,
        progress: tickets.length ? done / tickets.length : 0,
        budgetUsd,
        spentUsd,
        deadline: Number.isFinite(deadline) ? deadline : 0,
        leadDeptId: lead ? consoleDeptId(lead.leadDepartment) : "exec",
      };
    });
  }

  /* ------------------------------------------------------------------ *
   * Money, learning and the rollup
   * ------------------------------------------------------------------ */

  /** Budget rows for the newest period on record, in the console's one-money-dimension shape. */
  envelopes(): Envelope[] {
    const latest = this.tables.budgets.reduce((p, b) => (b.period > p ? b.period : p), "");
    return this.tables.budgets
      .filter((b) => b.period === latest)
      .map((b) => {
        const isCompany = b.scope === "company";
        const deptId = isCompany ? undefined : consoleDeptId(b.scope);
        const room = deptId ? consoleDept(deptId) : undefined;
        return {
          id: b.id,
          scope: isCompany ? "company" : "department",
          name: isCompany ? "Company" : (room?.name ?? titleCase(b.scope)),
          ...(deptId ? { deptId } : {}),
          llmUsd: toUsd(b.spent),
          computeUsd: 0,
          externalUsd: 0,
          seatHours: 0,
          capLlmUsd: toUsd(b.allocated),
          capComputeUsd: 0,
          capExternalUsd: 0,
          capSeatHours: 0,
        };
      });
  }

  taskTypes(): TaskType[] {
    const byType = new Map<string, OrgTicket[]>();
    for (const t of this.ticketRows) {
      const list = byType.get(t.taskType) ?? [];
      list.push(t);
      byType.set(t.taskType, list);
    }
    const history = this.tables.sopRuns.flatMap((run) =>
      run.history.map((h) => ({
        run,
        h,
        ticket: this.ticketRows.find((t) => t.id === run.ticketId),
      })),
    );
    const today = utcDay(Date.now());
    return [...byType.entries()].map(([id, tickets]) => {
      const first = tickets[0] as OrgTicket;
      const room = consoleDeptId(first.department);
      const mine = history.filter((x) => x.ticket?.taskType === id);
      const level = mine.reduce((best, x) => {
        const rec = x.h.employeeId ? (this.levelsByEmployee.get(x.h.employeeId) ?? []) : [];
        const n = rec
          .filter((l) => l.taskType === id)
          .reduce((m, l) => Math.max(m, Number(l.level.slice(1)) || 0), 0);
        return Math.max(best, n);
      }, 0);
      const shadow = mine.filter((x) => {
        const rec = x.h.employeeId ? (this.levelsByEmployee.get(x.h.employeeId) ?? []) : [];
        return rec.filter((l) => l.taskType === id).every((l) => l.level === "G0");
      }).length;
      const passes = mine.filter((x) => x.h.outcome === "pass").length;
      const cost = mine.reduce((n, x) => n + x.h.costMicros, 0);
      const teacher = mine.filter((x) => {
        const e = this.employees.find((y) => y.id === x.h.employeeId);
        return e?.brain.tier === "teacher";
      }).length;
      const trend = Array.from({ length: 12 }, (_, i) => {
        const day = today - (11 - i) * DAY_MS;
        return mine.filter((x) => utcDay(Date.parse(x.h.at)) === day).length;
      });
      return {
        id,
        label: titleCase(id.split(".").slice(1).join(" ") || id),
        deptId: room,
        level: Math.min(level, 3) as 0 | 1 | 2 | 3,
        shadowRuns: shadow,
        heldOutPass: mine.length ? passes / mine.length : 0,
        assistedRuns: mine.length - shadow,
        costPerRun: mine.length ? cost / mine.length / 1e6 : 0,
        teacherShare: mine.length ? teacher / mine.length : 0,
        trend,
      } satisfies TaskType;
    });
  }

  /**
   * The last days on which anything happened, ending today. Days with no runs are real zeros, not
   * invented history; a company that never ran gets an empty series.
   */
  daily(now: Date): DailyPoint[] {
    const entries = this.tables.sopRuns.flatMap((run) =>
      run.history.flatMap((h) => {
        const at = Date.parse(h.at);
        return Number.isFinite(at) ? [{ at, h }] : [];
      }),
    );
    const doneTickets = this.ticketRows.filter((t) => t.status === "done");
    const doneDays = doneTickets
      .map((t) => Date.parse(t.updatedAt))
      .filter((n) => Number.isFinite(n));
    if (entries.length === 0 && doneDays.length === 0) return [];

    const all = [...entries.map((e) => e.at), ...doneDays];
    const first = utcDay(Math.min(...all));
    const last = utcDay(Math.max(now.getTime(), ...all));
    const span = Math.min(Math.max(Math.round((last - first) / DAY_MS) + 1, 1), 30);
    const start = last - (span - 1) * DAY_MS;

    const days: DailyPoint[] = [];
    for (let day = start; day <= last; day += DAY_MS) {
      const mine = entries.filter((e) => utcDay(e.at) === day);
      const usd = mine.reduce((n, e) => n + e.h.costMicros, 0) / 1e6;
      const teacherRuns = mine.filter((e) => {
        const emp = this.employees.find((y) => y.id === e.h.employeeId);
        return emp?.brain.tier === "teacher";
      }).length;
      const ticketsDone = doneTickets.filter((t) => utcDay(Date.parse(t.updatedAt)) === day).length;
      days.push({ day: dayKey(day), usd, runs: mine.length, teacherRuns, ticketsDone });
    }
    return days;
  }

  /** The full boot event, stamped with the runtime's cursor. */
  boot(ts: number, now: Date = new Date()): CompanyBoot {
    return {
      id: `boot_${ts.toString(36)}`,
      ts,
      source: "vault",
      t: "company.boot",
      departments: this.departments(),
      seats: this.seats(),
      goals: this.goals(now),
      projects: this.projects(),
      tickets: this.tickets(),
      envelopes: this.envelopes(),
      taskTypes: this.taskTypes(),
      daily: this.daily(now),
    };
  }
}

/** A room's centre, re-exported so the operator can place an effect without importing the table. */
export const deptCentre = (deptId: string): { x: number; y: number } => roomCentre(deptId);
