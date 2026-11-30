/**
 * Wires the company (org) for the CLI: one SQLite file, the real ports from vaultd, and the
 * "apply decided cards" step. org decides nothing for the user; every approval it acts on is a card
 * a human decided in the vault, and `reconcile` is how the answer reaches org's store no matter
 * where the human gave it (this terminal, the web console, or the clock running out).
 */
import type {
  AgentRunnerPort,
  ApprovalCard,
  ApprovalPort,
  NewApprovalCard,
  AuditPort,
  ModelPort,
  TokenIssuerPort,
} from "@hades/schemas";
import { newId } from "@hades/schemas";
import {
  RoleRegistry,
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

const BIND_TOOL = "binding tool";
const BIND_HASH = "binding hash";

/**
 * org binds every card to a pseudo-tool name and `hashArgs(tool, args)` of the stored state it is
 * about. vaultd's approval port refuses any card that names a tool or an args hash, because those
 * are the gateway's own: that is what stops a runtime dressing up a bad call. So the binding
 * travels as two facts (first, so the vault's 32-fact limit never cuts them), and is put back on
 * the card when org reads it. org still re-hashes its stored state when it applies a decision, so a
 * state change after the card was shown is still refused. What is lost: the vault does not know the
 * binding as a field. Gateway cards pass through untouched.
 */
export function orgApprovalPort(inner: ApprovalPort): ApprovalPort {
  const restore = <T extends ApprovalCard | undefined>(c: T): T => {
    if (!c || c.kind === "reserved-action") return c;
    const tool = c.facts[BIND_TOOL];
    const hash = c.facts[BIND_HASH];
    if (!tool || !hash) return c;
    const { [BIND_TOOL]: _t, [BIND_HASH]: _h, ...facts } = c.facts;
    return { ...c, tool, argsHash: hash, facts };
  };
  return {
    request: async (card) => {
      const { tool, argsHash, ...rest } = card;
      const bound: NewApprovalCard = {
        ...rest,
        facts: {
          ...(tool ? { [BIND_TOOL]: tool } : {}),
          ...(argsHash ? { [BIND_HASH]: argsHash } : {}),
          ...rest.facts,
        },
      };
      return restore(await inner.request(bound));
    },
    get: async (id) => restore(await inner.get(id)),
    list: async (f) => (await inner.list(f)).map((c) => restore(c)),
    wait: async (id, o) => restore(await inner.wait(id, o)),
    redeem: (c, t, a) => inner.redeem(c, t, a),
  };
}

export function openCompany(
  ctx: Pick<CliContext, "now">,
  paths: Pick<Paths, "orgDb">,
  ports: CompanyPorts,
  opts: { roles?: RoleRegistry; executor?: StageExecutor; store?: SqliteOrgStore } = {},
): Company {
  const store = opts.store ?? new SqliteOrgStore(paths.orgDb);
  const deps: OrgDeps = {
    store,
    clock: { now: ctx.now },
    ids: { next: (prefix) => newId(prefix, ctx.now()) },
    approvals: orgApprovalPort(ports.approvals),
    audit: ports.audit,
    ...(ports.tokens ? { tokens: ports.tokens } : {}),
    ...(ports.runner ? { runner: ports.runner } : {}),
    ...(ports.lessons ? { lessons: ports.lessons } : {}),
    ...(ports.model ? { model: ports.model } : {}),
  };
  const org = createOrg(deps, {
    ...(opts.roles ? { roles: opts.roles } : {}),
    ...(opts.executor ? { executor: opts.executor } : {}),
  });
  return { org, store, close: () => store.close() };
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
