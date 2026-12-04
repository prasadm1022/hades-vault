/** The commands that work with the company: goal, inbox, approve, deny, status, employees, teams, budget, run. */
import { existsSync } from "node:fs";
import type { TeacherRunRecord } from "@hades/adapters";
import {
  createBuiltinTools,
  AnthropicProvider,
  MemoryEventSink,
  type RunEvent,
} from "@hades/runtime";
import {
  DepartmentId,
  IsoTimestamp,
  type AgentRunnerPort,
  type ApprovalCard,
  type Money,
} from "@hades/schemas";
import type { VaultPorts } from "@hades/vaultd";
import { consoleDeptId, createRunTraceSink, openTraceBus, type Tier } from "@hades/trace";
import {
  AgentStageExecutor,
  RoleRegistry,
  SopRegistry,
  SqliteOrgStore,
  defaultNeeds,
  periodOf,
  usd,
} from "@hades/org";
import { argc, flag, str, type CommandSpec, type Invocation, type Outcome } from "../command";
import {
  budgetRows,
  describeApplied,
  dollars,
  freeTeamOfCharter,
  openCompany,
  parseDollars,
  reconcile,
  type Applied,
  type Company,
} from "../company";
import { readConfig } from "../config";
import type { ProviderFactory } from "../context";
import { CliError, ExitCode } from "../exit";
import { clean } from "../io";
import { startLearning, type Learning } from "../learning";
import { buildKit } from "../packs";
import { isSlotTicket } from "../schedule";
import { count, countsText, renderCard, table } from "../render";
import { buildRunner } from "../runner";
import { openScrapeGuard } from "../scrape";
import { buildTeacher } from "../teacher";
import { connect, daemonStatus } from "../vaultctl";

const defaultProvider: ProviderFactory = (cfg, runtime) => ({
  provider: new AnthropicProvider({ egress: runtime, secretHandle: cfg.model.secretHandle }),
  model: cfg.model.model,
});

function parseOverrides(inv: Invocation): {
  priority?: 1 | 2 | 3 | 4 | 5;
  deadline?: string;
  budget?: Money;
} {
  const out: { priority?: 1 | 2 | 3 | 4 | 5; deadline?: string; budget?: Money } = {};
  const p = str(inv, "priority");
  if (p !== undefined) {
    if (!/^[1-5]$/.test(p))
      throw new CliError(ExitCode.usage, "--priority is a number from 1 (highest) to 5");
    out.priority = Number(p) as 1 | 2 | 3 | 4 | 5;
  }
  const d = str(inv, "deadline");
  if (d !== undefined) {
    const parsed = IsoTimestamp.safeParse(d);
    if (!parsed.success)
      throw new CliError(ExitCode.usage, "--deadline is a time like 2026-12-31T17:00:00Z");
    out.deadline = parsed.data;
  }
  const b = str(inv, "budget");
  if (b !== undefined) out.budget = usd(parseDollars(b));
  return out;
}

export const goalCommand: CommandSpec = {
  name: "goal",
  summary: "give the company a goal; it proposes a charter and a card asks you to confirm",
  usage: ['goal "<text>" [--priority 1-5] [--deadline <time>] [--budget <dollars>]'],
  options: {
    priority: { type: "string", description: "1 (highest) to 5; yours, never the model's" },
    deadline: { type: "string", description: "an ISO time, for example 2026-12-31T17:00:00Z" },
    budget: { type: "string", description: "a charter budget in dollars" },
  },
  async run(inv): Promise<Outcome> {
    const text = inv.positionals.join(" ").trim();
    if (!text) throw new CliError(ExitCode.usage, 'missing argument: "<goal text>"');
    const { ctx, paths } = inv;
    readConfig(paths);
    const overrides = parseOverrides(inv);
    const c = await connect(paths, { console: false });
    const company = openCompany(
      ctx,
      paths,
      {
        approvals: c.runtime.ports.approvals,
        audit: c.runtime.ports.audit,
        ...(ctx.model ? { model: ctx.model } : {}),
      },
      ctx.makeRoles ? { roles: ctx.makeRoles() } : {},
    );
    try {
      // Always the console source: a coding agent's goals arrive through the intake server, never
      // here. A goal typed with no terminal (a script, or an agent's shell) is tainted all the same,
      // so its runs lose every reserved action and the card says so.
      const goal = await company.org.intake.submitGoal({
        text,
        source: "console",
        ...(ctx.io.interactive ? {} : { taint: { tainted: true, sources: ["cli:no-terminal"] } }),
      });
      const charter = await company.org.intake.proposeCharter(goal.id, overrides);
      const card = await company.org.intake.requestConfirmation(charter.id);
      const data = {
        goalId: goal.id,
        tainted: goal.taint.tainted,
        charterId: charter.id,
        title: charter.title,
        leadDepartment: charter.leadDepartment,
        supportingDepartments: charter.supportingDepartments,
        priority: charter.priority,
        cardId: card.id,
        cardExpiresAt: card.expiresAt,
      };
      const text2 = [
        `Goal ${goal.id} is a draft. Proposed charter ${charter.id}: ${clean(charter.title)}`,
        `  lead department ${charter.leadDepartment}, priority ${charter.priority}`,
        ...charter.objectives.map((o, i) => `  objective ${i + 1}: ${clean(o)}`),
        goal.taint.tainted
          ? "  This goal was typed with no terminal, so it is tainted: its runs cannot use reserved actions."
          : "",
        `Nothing starts until you confirm card ${card.id} (expires ${card.expiresAt}):`,
        `  hades inbox ${card.id}   to read it`,
        `  hades approve ${card.id}   to confirm it here, or use hades console`,
      ]
        .filter(Boolean)
        .join("\n");
      return { data, text: text2 };
    } finally {
      company.close();
      c.close();
    }
  },
};

export const inboxCommand: CommandSpec = {
  name: "inbox",
  summary: "approval cards waiting for you, or one card in full",
  usage: ["inbox [--all]", "inbox <card-id>"],
  options: { all: { type: "boolean", description: "include cards already decided" } },
  async run(inv): Promise<Outcome> {
    const [id] = argc(inv, 0, 1, "[card-id]");
    const { ctx, paths } = inv;
    readConfig(paths);
    const c = await connect(paths, { console: true });
    try {
      const api = c.console;
      if (!api) throw new CliError(ExitCode.failure, "no console endpoint");
      const now = ctx.now();
      if (id) {
        const card = await api.get(id);
        if (!card) throw new CliError(ExitCode.failure, `no card ${clean(id)}`);
        return { data: { card }, text: renderCard(card, now) };
      }
      const cards = await api.list(flag(inv, "all") ? undefined : { status: "pending" });
      const digest = await api.digest();
      const rows = cards.map((k) => [
        k.id,
        k.kind,
        k.actionClass ?? "-",
        k.status,
        k.title,
        k.expiresAt,
      ]);
      const text =
        cards.length === 0
          ? "No cards are waiting. Nothing is blocked on you."
          : `${table(["card", "kind", "class", "status", "title", "expires"], rows)}\n\n${clean(digest.text)}\nRead one with: hades inbox <card-id>`;
      return { data: { cards, digest }, text };
    } finally {
      c.close();
    }
  },
};

function decideCommand(decision: "approve" | "deny"): CommandSpec {
  const approve = decision === "approve";
  return {
    name: approve ? "approve" : "deny",
    summary: approve
      ? "approve a card (asks for your passphrase at the terminal)"
      : "deny a card (no passphrase needed)",
    usage: approve
      ? ["approve <card-id> [--by <name>] [--totp]"]
      : ["deny <card-id> [--by <name>]"],
    options: {
      by: { type: "string", description: "the name this decision is recorded under" },
      ...(approve
        ? {
            totp: {
              type: "boolean" as const,
              description: "give a one-time code instead of the passphrase",
            },
          }
        : {}),
    },
    async run(inv): Promise<Outcome> {
      const id = argc(inv, 1, 1, "<card-id>")[0] as string;
      const { ctx, paths } = inv;
      const cfg = readConfig(paths);
      // Approval is a presence check. A pipe, a script or an agent's shell is not a person.
      if (approve && !ctx.io.interactive) {
        throw new CliError(
          ExitCode.denied,
          "approving needs a person at a terminal",
          "Run `hades approve` yourself in a terminal, or use `hades console`.",
        );
      }
      const by = str(inv, "by") ?? cfg.approver;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(by) || by === "org") {
        throw new CliError(
          ExitCode.usage,
          "--by must be a short name (letters, digits, . _ -), not org",
        );
      }
      const c = await connect(paths, { console: true });
      try {
        const api = c.console;
        if (!api) throw new CliError(ExitCode.failure, "no console endpoint");
        const card = await api.get(id);
        if (!card) throw new CliError(ExitCode.failure, `no card ${clean(id)}`);
        if (card.status !== "pending") {
          throw new CliError(ExitCode.failure, `card ${card.id} is already ${card.status}`);
        }
        let decided: ApprovalCard;
        if (approve) {
          // The card is shown first, as the vault restated it; the passphrase is the act of approving.
          ctx.io.err(`${renderCard(card, ctx.now())}\n\n`);
          const totp = flag(inv, "totp");
          const secret = await ctx.io.readSecret(
            totp ? "One-time code: " : `Passphrase to approve ${card.id} as ${by}: `,
          );
          decided = await api.decide(card.id, {
            decision: "approve",
            by,
            stepUp: totp
              ? { method: "totp", code: secret.trim() }
              : { method: "passphrase", passphrase: secret },
          });
        } else {
          decided = await api.decide(card.id, { decision: "deny", by });
        }
        const applied = await applyToCompany(inv, c.runtime.ports);
        const waiting =
          decided.status === "pending" && decided.requires.secondApprover
            ? "A second approver is still needed."
            : "";
        const text = [
          `Card ${decided.id} is now ${decided.status}${decided.decidedBy ? ` (decided by ${clean(decided.decidedBy)})` : ""}. ${waiting}`.trim(),
          ...applied.map((a) => `  ${describeApplied(a)}`),
        ].join("\n");
        return { data: { card: decided, applied }, text };
      } finally {
        c.close();
      }
    },
  };
}

/**
 * Tell the company about every decided card. Without a company yet there is nothing to tell. A run
 * that started under a pack's SOP cannot be resumed (an escalation answered, say) without that
 * definition, so the packs are read when, and only when, some run has one. The decision itself is
 * already made in vaultd, so a pack that fails its checks here is a warning, and the cards that
 * need it stay unapplied (and are reported as such) until the pack is fixed.
 */
async function applyToCompany(inv: Invocation, ports: VaultPorts): Promise<Applied[]> {
  if (!existsSync(inv.paths.orgDb)) return [];
  const store = new SqliteOrgStore(inv.paths.orgDb);
  try {
    let definitions = new SopRegistry();
    let roles: RoleRegistry | undefined;
    if (store.sopRuns.list().some((r) => r.definitionId)) {
      try {
        ({ definitions, roles } = await buildKit(inv.ctx, inv.paths, { skills: false }));
      } catch (e) {
        if (!(e instanceof CliError)) throw e;
        if (!inv.json) inv.ctx.io.err(`warning: ${e.message}\n`);
      }
    }
    const company = openCompany(
      inv.ctx,
      inv.paths,
      { approvals: ports.approvals, audit: ports.audit },
      { definitions, store, ...(roles ? { roles } : {}) },
    );
    // Another `hades` (a run in another terminal) may hold the org file for a moment.
    for (let attempt = 0; ; attempt++) {
      try {
        return await reconcile(company, ports.approvals, inv.ctx.now());
      } catch (e) {
        if (attempt >= 5 || !(e instanceof Error) || !/locked|busy/i.test(e.message)) throw e;
        await new Promise((r) => setTimeout(r, 40));
      }
    }
  } finally {
    store.close();
  }
}

export const approveCommand = decideCommand("approve");
export const denyCommand = decideCommand("deny");

export const statusCommand: CommandSpec = {
  name: "status",
  summary: "vaultd, the kill switch, cards, work in flight and this month's budget",
  usage: ["status"],
  async run(inv): Promise<Outcome> {
    argc(inv, 0, 0, "no arguments");
    const { ctx, paths } = inv;
    readConfig(paths);
    const st = await daemonStatus(paths);
    let kill: { killed: boolean; reason?: string | undefined } | undefined;
    let pendingCards: number | undefined;
    let applied: Applied[] = [];
    if (st.running) {
      const c = await connect(paths, { console: true });
      try {
        kill = await c.console?.killState();
        pendingCards = (await c.console?.list({ status: "pending" }))?.length;
        applied = await applyToCompany(inv, c.runtime.ports);
      } finally {
        c.close();
      }
    }
    let org: Record<string, unknown> | null = null;
    let budgets: ReturnType<typeof budgetRows> = [];
    const lines: string[] = [];
    if (existsSync(paths.orgDb)) {
      const store = new SqliteOrgStore(paths.orgDb);
      try {
        const goals = count(store.goals.list(), (g) => g.status);
        const charters = count(store.charters.list(), (g) => g.status);
        const tickets = count(store.tickets.list(), (t) => t.status);
        const runs = count(store.sopRuns.list(), (r) => r.status);
        org = { goals, charters, tickets, runs };
        budgets = budgetRows(store, periodOf(ctx.now()));
        lines.push(
          `goals: ${countsText(goals)}`,
          `charters: ${countsText(charters)}`,
          `tickets: ${countsText(tickets)}`,
          `runs: ${countsText(runs)}`,
        );
      } finally {
        store.close();
      }
    } else lines.push('no work yet: hades goal "..." (or hades demo)');
    const data = {
      vaultd: { running: st.running, pid: st.state?.pid ?? null },
      killSwitch: kill ? { engaged: kill.killed, reason: kill.reason ?? null } : null,
      pendingCards: pendingCards ?? null,
      org,
      budgets,
      applied,
    };
    const text = [
      st.running
        ? `vaultd: running (pid ${st.state?.pid})`
        : "vaultd: not running (hades vault start)",
      kill
        ? `kill switch: ${kill.killed ? `ENGAGED (${clean(kill.reason ?? "no reason")})` : "not engaged"}`
        : "",
      pendingCards !== undefined ? `cards waiting for you: ${pendingCards}` : "",
      ...lines,
      budgets.length
        ? `budget ${periodOf(ctx.now())}: ${budgets.map((b) => `${b.scope} ${b.remaining} left`).join(", ")}`
        : "",
      ...applied.map((a) => `applied: ${describeApplied(a)}`),
    ]
      .filter(Boolean)
      .join("\n");
    return { data, text };
  },
};

function storeOrEmpty(inv: Invocation): SqliteOrgStore | undefined {
  readConfig(inv.paths);
  return existsSync(inv.paths.orgDb) ? new SqliteOrgStore(inv.paths.orgDb) : undefined;
}

function departmentFilter(inv: Invocation): string | undefined {
  const d = str(inv, "department");
  if (d === undefined) return undefined;
  if (!DepartmentId.safeParse(d).success) {
    throw new CliError(ExitCode.usage, `unknown department ${clean(d).slice(0, 40)}`);
  }
  return d;
}

export const employeesCommand: CommandSpec = {
  name: "employees",
  summary: "who works here: role, department, status, brain tier",
  usage: ["employees [--department <id>] [--all]"],
  options: {
    department: { type: "string", description: "only this department" },
    all: { type: "boolean", description: "include retired employees" },
  },
  async run(inv): Promise<Outcome> {
    argc(inv, 0, 0, "no arguments");
    const department = departmentFilter(inv);
    const store = storeOrEmpty(inv);
    try {
      const list = (
        store?.employees.list(
          department ? { department: department as DepartmentId } : undefined,
        ) ?? []
      ).filter((e) => flag(inv, "all") || e.status !== "retired");
      const text = list.length
        ? table(
            ["id", "name", "role", "department", "status", "tier", "team", "failed reviews"],
            list.map((e) => [
              e.id,
              e.name,
              e.roleId,
              e.department,
              e.status,
              e.brain.tier,
              e.teamId ?? "-",
              String(e.failedReviews),
            ]),
          )
        : "No employees yet. Teams are formed when work starts.";
      return { data: { employees: list }, text };
    } finally {
      store?.close();
    }
  },
};

export const teamsCommand: CommandSpec = {
  name: "teams",
  summary: "teams HR formed, their lead and members",
  usage: ["teams [--department <id>] [--all]"],
  options: {
    department: { type: "string", description: "only this department" },
    all: { type: "boolean", description: "include dissolved teams" },
  },
  async run(inv): Promise<Outcome> {
    argc(inv, 0, 0, "no arguments");
    const department = departmentFilter(inv);
    const store = storeOrEmpty(inv);
    try {
      const list = (
        store?.teams.list(department ? { department: department as DepartmentId } : undefined) ?? []
      ).filter((t) => flag(inv, "all") || t.status === "active");
      const text = list.length
        ? table(
            ["id", "name", "department", "status", "lead", "members", "charter"],
            list.map((t) => [
              t.id,
              t.name,
              t.department,
              t.status,
              t.leadId,
              String(t.memberIds.length),
              t.charterId ?? "-",
            ]),
          )
        : "No teams yet. A team is formed when a ticket starts.";
      return { data: { teams: list }, text };
    } finally {
      store?.close();
    }
  },
};

export const budgetCommand: CommandSpec = {
  name: "budget",
  summary: "monthly department budgets; set one, or ask to raise one",
  usage: [
    "budget",
    "budget set <department> <dollars>",
    "budget raise <department> <dollars> [--reason <text>]",
  ],
  subcommands: ["list", "set", "raise"],
  defaultSub: "list",
  options: {
    reason: { type: "string", description: "a note shown on the card, marked unverified" },
  },
  async run(inv): Promise<Outcome> {
    const { ctx, paths } = inv;
    // Arguments are checked before anything is read, so a usage error is a usage error everywhere.
    const args =
      inv.sub === "list"
        ? argc(inv, 0, 0, "no arguments")
        : argc(inv, 2, 2, "<department> <dollars>");
    readConfig(paths);
    if (inv.sub === "list") {
      const store = storeOrEmpty(inv);
      try {
        const period = periodOf(ctx.now());
        const rows = store ? budgetRows(store, period) : [];
        const text = rows.length
          ? `${table(
              ["department", "allocated", "spent", "remaining"],
              rows.map((r) => [r.scope, r.allocated, r.spent, r.remaining]),
            )}\n(${period}, USD)`
          : `No budget envelopes for ${period}. Set one with: hades budget set <department> <dollars>`;
        return { data: { period, rows }, text };
      } finally {
        store?.close();
      }
    }
    const [scopeText, amountText] = args;
    const scope = DepartmentId.safeParse(scopeText);
    if (!scope.success && scopeText !== "company") {
      throw new CliError(
        ExitCode.usage,
        `unknown department ${clean(scopeText ?? "").slice(0, 40)}`,
      );
    }
    const amount = parseDollars(amountText as string);
    if (amount <= 0n) throw new CliError(ExitCode.usage, "the amount must be more than zero");
    const target = (scope.success ? scope.data : "company") as DepartmentId | "company";
    if (inv.sub === "set" && !ctx.io.interactive) {
      // An envelope is money an agent may spend; a person sets it.
      throw new CliError(ExitCode.denied, "setting a budget needs a person at a terminal");
    }
    const c = await connect(paths, { console: false });
    const company = openCompany(ctx, paths, {
      approvals: c.runtime.ports.approvals,
      audit: c.runtime.ports.audit,
    });
    try {
      const period = company.org.budgets.period();
      if (inv.sub === "set") {
        company.org.budgets.allocate(target, amount);
        await c.runtime.ports.audit.append({
          actor: "cli",
          action: "budget.allocated",
          subject: target,
          data: { period, micros: amount.toString() },
        });
        return {
          data: { scope: target, period, allocated: dollars(amount) },
          text: `${target} has ${dollars(amount)} for ${period}`,
        };
      }
      const card = await company.org.budgets.requestIncrease({
        scope: target,
        amountMicros: amount,
        ...(str(inv, "reason") ? { reason: str(inv, "reason") as string } : {}),
      });
      return {
        data: { cardId: card.id, scope: target, increase: dollars(amount) },
        text: `Card ${card.id} asks you to raise ${target} by ${dollars(amount)}.\n  hades approve ${card.id}`,
      };
    } finally {
      company.close();
      c.close();
    }
  },
};

export const runCommand: CommandSpec = {
  name: "run",
  summary: "run a ticket through the SOP: brief, plan, build, verify, review, deliver, retro",
  usage: [
    "run <ticket-id> [--max-steps <n>] [--passphrase-stdin]",
    "run <ticket-id> --teacher <claude-code|codex|qoder> --teacher-plan <api|subscription|enterprise> [--teacher-model <name>]",
  ],
  options: {
    "max-steps": { type: "string", description: "stop after this many stage attempts (100)" },
    "passphrase-stdin": {
      type: "boolean",
      description:
        "with `hades learn on`: read the vault passphrase (to seal the trace) from stdin",
    },
    teacher: {
      type: "string",
      description:
        "do the stages with this coding agent's CLI, headless (claude-code, codex, qoder)",
    },
    "teacher-plan": {
      type: "string",
      description: "the terms the teacher runs under: api, subscription or enterprise (required)",
    },
    "teacher-model": { type: "string", description: "the model name to ask the teacher for" },
  },
  async run(inv): Promise<Outcome> {
    const [ticketId] = argc(inv, 1, 1, "<ticket-id>");
    const { ctx, paths } = inv;
    const cfg = readConfig(paths);
    const maxText = str(inv, "max-steps");
    const maxSteps = maxText === undefined ? 100 : Number(maxText);
    if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 1000) {
      throw new CliError(ExitCode.usage, "--max-steps is a number from 1 to 1000");
    }
    if (!existsSync(paths.orgDb)) {
      throw new CliError(
        ExitCode.failure,
        "there is no work yet",
        'Give the company a goal first: hades goal "..."',
      );
    }
    const progress = (line: string): void => {
      if (!inv.json) ctx.io.err(`${line}\n`);
    };
    // The department packs: roles, SOPs and (in quarantine) skills. A pack that fails the loader's
    // checks stops the run here, before vaultd or a model is touched.
    const kit = await buildKit(ctx, paths, { skills: true });
    if (kit.note) progress(kit.note);
    // The learning store takes teacher runs once it is open (below); until then, and when
    // recording is off, a run the terms gate allowed is not kept, and the line says so.
    let learning: Learning | undefined;
    const keepTeacherRun = (rec: TeacherRunRecord): void | Promise<void> => {
      if (learning) return learning.recordTeacherRun(rec);
      progress("  not kept: learning is off or has no passphrase (hades learn on)");
    };
    // A coding agent's CLI as the teacher, behind the terms gate. Checked before vaultd is needed.
    const teacher = buildTeacher(
      ctx,
      {
        teacher: str(inv, "teacher"),
        plan: str(inv, "teacher-plan"),
        model: str(inv, "teacher-model"),
      },
      progress,
      keepTeacherRun,
    );
    // An agent-running process gets the runtime endpoint only, never the console's.
    const c = await connect(paths, { console: false });
    // Whatever happens from here on, the learning store is closed and its key zeroed, the company's
    // store is closed and the vaultd connection is dropped.
    let company: Company | undefined;
    // `hades trace` creates <home>/trace.sqlite. When it is there, this run is also the run feed the
    // dashboard watches; without it there is no timeline to write to and the sink is skipped.
    const traceBus = existsSync(paths.traceDb) ? openTraceBus(paths.traceDb) : undefined;
    const traceSink = traceBus
      ? createRunTraceSink({
          bus: traceBus,
          seatOf: (employeeId) => {
            const employee = company?.store.employees.get(employeeId);
            if (!employee) return undefined;
            const level = (company?.store.levels.list({ employeeId }) ?? []).reduce(
              (n, l) => Math.max(n, Number(l.level.slice(1)) || 0),
              0,
            );
            return {
              seatId: employee.id,
              deptId: consoleDeptId(employee.department),
              tier: `G${Math.min(level, 3)}` as Tier,
            };
          },
          now: ctx.now,
        })
      : undefined;
    try {
      learning = await startLearning(inv, cfg, c.runtime.ports.audit, progress);
      const before = new Set(learning?.store.traces.list().map((t) => t.id));
      const sink = new MemoryEventSink();
      const emit = sink.emit.bind(sink);
      sink.emit = (e: RunEvent): void => {
        emit(e);
        // The recorder scrubs, applies the terms gate and the taint rule, seals, and never throws.
        learning?.sink.emit(e);
        // The dashboard's run feed: real turns and tools, written only when `hades trace` set it up.
        traceSink?.emit(e);
        if (e.type === "approval" && e.status === "waiting") {
          progress(
            `  waiting for card ${e.cardId} (${e.tool}). Approve it in another terminal: hades approve ${e.cardId}`,
          );
        }
      };
      const tools = ctx.makeTools?.(cfg) ?? createBuiltinTools({ gh: false });
      const choice = (ctx.makeProvider ?? defaultProvider)(cfg, c.runtime);
      // The site-terms gate: a skill that declares scraping reads only hosts a person has reviewed.
      const scrapePreflight = await openScrapeGuard({
        paths,
        audit: c.runtime.ports.audit,
        now: ctx.now,
        ...(ctx.makeSkills ? { skills: ctx.makeSkills } : {}),
      });
      if (teacher) {
        progress(
          `teacher ${str(inv, "teacher")} (${str(inv, "teacher-plan")}) does the stages; its own tools are off and its network is its own`,
        );
      }
      const runner: AgentRunnerPort =
        teacher ??
        buildRunner({
          ports: c.runtime.ports,
          choice,
          tools,
          now: ctx.now,
          sink,
          scrapePreflight,
        });
      const { roles, definitions } = kit;
      const executor = new AgentStageExecutor(
        { runner, tokens: c.runtime.ports.tokens },
        { roles, toolCatalog: tools.map((t) => t.spec) },
      );
      company = openCompany(
        ctx,
        paths,
        {
          approvals: c.runtime.ports.approvals,
          audit: c.runtime.ports.audit,
          tokens: c.runtime.ports.tokens,
          runner,
          ...(learning ? { lessons: learning.lessons } : {}),
        },
        { roles, definitions, executor },
      );
      const applied = await reconcile(company, c.runtime.ports.approvals, ctx.now());
      applied.forEach((a) => progress(describeApplied(a)));
      const ticket = company.store.tickets.get(ticketId as string);
      if (!ticket) throw new CliError(ExitCode.failure, `no ticket ${clean(ticketId ?? "")}`);
      if (!company.store.sopRuns.get(ticket.id)) {
        const needs = defaultNeeds(ticket.department);
        // A slot ticket of a schedule goes to the team its charter already has, when that team is
        // free: asking HR would hire a new team for every slot (see `freeTeamOfCharter`).
        const own = isSlotTicket(ticket.id)
          ? freeTeamOfCharter(company.store, ticket, needs)
          : undefined;
        if (own) {
          await company.org.deps.audit.append({
            actor: "cli",
            action: "run.team-reused",
            subject: own.id,
            data: { ticketId: ticket.id, charterId: ticket.charterId },
          });
          progress(`team ${own.id} reused (this charter's own team)`);
          await company.org.sop.start(ticket.id, own.id);
        } else {
          const formed = await company.org.hr.formTeam({
            department: ticket.department,
            needs,
            charterId: ticket.charterId,
          });
          progress(
            `team ${formed.team.id} ${formed.reused ? "reused" : `formed with ${formed.members.length} member(s)`}`,
          );
          await company.org.sop.start(ticket.id, formed.team.id);
        }
      }
      let state = company.store.sopRuns.require(ticket.id);
      for (let i = 0; i < maxSteps; i++) {
        const r = await company.org.sop.step(ticket.id);
        state = r.state;
        progress(`stage ${state.stage}: ${state.status}`);
        if (state.status !== "ready" || r.interrupted) break;
        if (i === maxSteps - 1) {
          throw new CliError(ExitCode.failure, `the run did not settle in ${maxSteps} steps`);
        }
      }
      const done = state.status === "completed";
      const hint =
        state.status === "awaiting-budget"
          ? `Set a budget: hades budget set ${ticket.department} <dollars>`
          : state.status === "awaiting-approval" && state.pendingCardId
            ? `Approve card ${state.pendingCardId}, then run this again.`
            : state.status === "escalated" || state.status === "blocked-veto"
              ? "It needs your decision: see hades inbox."
              : "";
      const spent = state.history.reduce((n, h) => n + h.costMicros, 0);
      // What this run left in the learning store: kept in full, or withheld by the terms gate.
      const mine = (learning?.store.traces.list() ?? []).filter((t) => !before.has(t.id));
      const recorded = {
        on: learning !== undefined,
        traces: mine.length,
        kept: mine.filter((t) => !t.contentWithheld).length,
        withheld: mine.filter((t) => t.contentWithheld).length,
      };
      return {
        data: {
          ticketId: ticket.id,
          status: state.status,
          stage: state.stage,
          pendingCardId: state.pendingCardId ?? null,
          attempts: state.history.length,
          costMicros: spent,
          events: sink.events.length,
          definitionId: state.definitionId ?? null,
          packs: kit.installed?.packs ?? [],
          learning: recorded,
        },
        text: [
          `ticket ${ticket.id}: ${done ? "done" : state.status} (stage ${state.stage}, ${state.history.length} attempt(s), ${dollars(BigInt(spent))})`,
          learning
            ? `learning: ${recorded.traces} run(s) recorded (${recorded.kept} kept, ${recorded.withheld} withheld by the terms gate)`
            : "",
          hint,
        ]
          .filter(Boolean)
          .join("\n"),
        exit: done ? ExitCode.ok : ExitCode.waiting,
      };
    } finally {
      await learning?.close();
      traceBus?.close();
      company?.close();
      c.close();
    }
  },
};
