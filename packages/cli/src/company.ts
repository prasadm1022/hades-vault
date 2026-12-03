/**
 * Wires the company (org) for the CLI: one SQLite file, the real ports from vaultd, and the
 * "apply decided cards" step. org decides nothing for the user; every approval it acts on is a card
 * a human decided in the vault, and `reconcile` is how the answer reaches org's store no matter
 * where the human gave it (this terminal, the web console, or the clock running out).
 */
import type {
  AgentRunnerPort,
  ApprovalPort,
  AuditPort,
  ModelPort,
  TokenIssuerPort,
} from "@hades/schemas";
import { newId, type Team } from "@hades/schemas";
import {
  RoleRegistry,
  SopRegistry,
  SqliteOrgStore,
  createOrg,
  decomposeCharter,
  formatUsd,
  periodOf,
  usd,
  type LessonSink,
  type Org,
  type OrgDeps,
  type OrgStore,
  type OrgTicket,
  type StageExecutor,
} from "@hades/org";
import type { Paths } from "./config";
import type { CliContext } from "./context";
import { CliError, ExitCode } from "./exit";
import { clean } from "./io";

export interface Company {
  org: Org;
  store: SqliteOrgStore;
  close(): void;
}

export interface CompanyPorts {
  approvals: ApprovalPort;
  audit: AuditPort;
  tokens?: TokenIssuerPort;
  runner?: AgentRunnerPort;
  lessons?: LessonSink;
  model?: ModelPort;
}

export function openCompany(
  ctx: Pick<CliContext, "now">,
  paths: Pick<Paths, "orgDb">,
  ports: CompanyPorts,
  opts: {
    roles?: RoleRegistry;
    /** The packs' SOP definitions. A run that started under one cannot be resumed without it. */
    definitions?: SopRegistry;
    executor?: StageExecutor;
    store?: SqliteOrgStore;
  } = {},
): Company {
  const store = opts.store ?? new SqliteOrgStore(paths.orgDb);
  const deps: OrgDeps = {
    store,
    clock: { now: ctx.now },
    ids: { next: (prefix) => newId(prefix, ctx.now()) },
    approvals: ports.approvals,
    audit: ports.audit,
    ...(ports.tokens ? { tokens: ports.tokens } : {}),
    ...(ports.runner ? { runner: ports.runner } : {}),
    ...(ports.lessons ? { lessons: ports.lessons } : {}),
    ...(ports.model ? { model: ports.model } : {}),
  };
  const org = createOrg(deps, {
    ...(opts.roles ? { roles: opts.roles } : {}),
    ...(opts.definitions ? { definitions: opts.definitions } : {}),
    ...(opts.executor ? { executor: opts.executor } : {}),
  });
  return { org, store, close: () => store.close() };
}

/**
 * A team that already works for this ticket's charter, covers what the department needs and has
 * nothing in flight, or undefined. A schedule opens a ticket for every slot under one active charter,
 * and org's HR counts a team on an active charter as busy, so asking it would hire a new team for
 * every slot (four a day for a six-hourly schedule). Reusing a free team hires nobody and widens
 * nobody's hands: the same people, in the same department, do the next slot.
 */
export function freeTeamOfCharter(
  store: OrgStore,
  ticket: Pick<OrgTicket, "charterId" | "department">,
  needs: readonly string[],
): Team | undefined {
  const parked = new Set(
    store.sopRuns
      .list()
      .filter((r) => r.status !== "completed")
      .map((r) => r.teamId),
  );
  const wanted = new Set(["project-manager", ...needs]);
  return store.teams.list({ department: ticket.department, status: "active" }).find((t) => {
    if (t.charterId !== ticket.charterId || parked.has(t.id)) return false;
    const members = t.memberIds.flatMap((id) => {
      const e = store.employees.get(id);
      return e && e.status !== "retired" ? [e] : [];
    });
    const roles = new Set(members.map((m) => m.roleId));
    return members.some((m) => m.id === t.leadId) && [...wanted].every((r) => roles.has(r));
  });
}

export interface Applied {
  cardId: string;
  purpose: string;
  /** What org did with the decision, or why it did not. */
  result: string;
  ok: boolean;
}

/**
 * Applies every org card the vault has decided (approved, denied or expired) and org has not yet
 * applied. A confirmed charter becomes active and is broken into tickets. Safe to repeat: org
 * applies a card once and refuses a second time, and a card still pending is left alone.
 */
export async function reconcile(
  company: Company,
  approvals: Pick<ApprovalPort, "get">,
  now: Date,
): Promise<Applied[]> {
  const out: Applied[] = [];
  for (const link of company.store.cardLinks.list().filter((l) => !l.appliedAt)) {
    const card = await approvals.get(link.id);
    if (!card) continue;
    const lapsed = card.status === "pending" && Date.parse(card.expiresAt) <= now.getTime();
    if (card.status === "pending" && !lapsed) continue;
    try {
      const r = await company.org.applyDecision(link.id);
      let result = r.status;
      if (link.purpose === "charter-confirm" && r.status === "confirmed") {
        const charter = company.store.charters.require(link.subjectId);
        const goal = company.store.goals.require(charter.goalId);
        const tickets = await decomposeCharter(company.org.deps, charter, goal);
        result = `confirmed; active with ${tickets.length} ticket(s)`;
      }
      out.push({ cardId: link.id, purpose: link.purpose, result, ok: true });
    } catch (e) {
      const msg = e instanceof Error ? clean(e.message) : "failed";
      out.push({ cardId: link.id, purpose: link.purpose, result: msg, ok: false });
    }
  }
  return out;
}

/** "12.5" is USD 12.50 in micro-dollars. No floats: the text is split and read as integers. */
export function parseDollars(text: string): bigint {
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (!m) {
    throw new CliError(
      ExitCode.usage,
      `"${clean(text).slice(0, 40)}" is not an amount in dollars (for example 25 or 12.50)`,
    );
  }
  return BigInt(m[1] as string) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
}

export const dollars = (micros: bigint): string => formatUsd(usd(micros));

export const describeApplied = (a: Applied): string =>
  `${a.purpose} card ${a.cardId}: ${a.ok ? a.result : `not applied (${a.result})`}`;

/** Envelope rows for the console and `hades budget`, with money formatted by org. */
export function budgetRows(
  store: OrgStore,
  period: string,
): { scope: string; allocated: string; spent: string; remaining: string }[] {
  return store.budgets.list({ period }).map((e) => {
    const allocated = BigInt(e.allocated.amountMinor);
    const spent = BigInt(e.spent.amountMinor);
    return {
      scope: e.scope,
      allocated: dollars(allocated),
      spent: dollars(spent),
      remaining: dollars(allocated - spent),
    };
  });
}

export const budgetView = (
  store: OrgStore,
  now: Date,
): { period: string; rows: ReturnType<typeof budgetRows> } => {
  const period = periodOf(now);
  return { period, rows: budgetRows(store, period) };
};
