import { MONTHLY_NET_LIMIT_BPS } from "@hades/org";
import { clean } from "./scanners";

/**
 * The deterministic checks behind `hades audit`. They are plain code over data the vault and the org
 * hold: no model, no network, no randomness, and nothing an agent can configure. Four checks, always
 * all four, in this order:
 *
 *  1. the audit hash chain verifies end to end;
 *  2. every external write has one matching, single-use receipt;
 *  3. every budget envelope keeps its invariants (no overspend, moves within the 20% limit);
 *  4. the ledger balances in every currency.
 *
 * There is no way to skip, add, remove or reconfigure a check from here: the list is frozen, the
 * function takes no selection, and a check that cannot run counts as a failure. The sources are
 * ports that the CLI wires to the vault, org and finance; this file imports none of them.
 */
export type ChainResult =
  { ok: true; entries: number } | { ok: false; brokenAt: number; reason: string };

export interface ExternalWrite {
  seq: number;
  tool: string;
  argsHash: string;
  /** The receipt the gateway consumed for this write. */
  receiptId?: string;
}

export interface ReceiptRecord {
  id: string;
  tool: string;
  argsHash: string;
  /** Set when the gateway consumed it. */
  usedAt?: string;
}

/** The fields of a budget envelope the check reads (the shape of `BudgetEnvelope`). */
export interface EnvelopeRecord {
  id: string;
  period: string;
  allocated: { amountMinor: string; currency: string };
  spent: { amountMinor: string; currency: string };
  movedNetMinor: string;
}

export interface TrialBalanceRow {
  currency: string;
  debitsMinor: string;
  creditsMinor: string;
}

type MaybeAsync<T> = T | Promise<T>;

export interface AuditSources {
  verifyChain(): MaybeAsync<ChainResult>;
  externalWrites(): MaybeAsync<readonly ExternalWrite[]>;
  receipts(): MaybeAsync<readonly ReceiptRecord[]>;
  budgets(): MaybeAsync<readonly EnvelopeRecord[]>;
  trialBalance(): MaybeAsync<readonly TrialBalanceRow[]>;
}

export const AUDIT_CHECK_IDS = Object.freeze([
  "audit-chain",
  "receipts",
  "budget-invariants",
  "ledger-balance",
] as const);
export type AuditCheckId = (typeof AUDIT_CHECK_IDS)[number];

export interface CheckResult {
  id: AuditCheckId;
  title: string;
  /** `error` means the check could not run. It fails the audit like `fail` does. */
  status: "pass" | "fail" | "error";
  detail: string;
  /** What failed, at most `MAX_PROBLEMS` lines, each short and free of secret values. */
  problems: string[];
}

export interface AuditReport {
  ok: boolean;
  at: string;
  checks: CheckResult[];
}

const TITLES: Record<AuditCheckId, string> = {
  "audit-chain": "Audit chain verifies",
  receipts: "Every external write has a receipt",
  "budget-invariants": "Budget invariants hold",
  "ledger-balance": "Ledger balances",
};

const MAX_PROBLEMS = 20;
const BPS = 10_000n;

const outcome = (id: AuditCheckId, pass: string, problems: string[]): CheckResult => ({
  id,
  title: TITLES[id],
  status: problems.length === 0 ? "pass" : "fail",
  detail: problems.length === 0 ? pass : `${problems.length} problem(s)`,
  problems: problems.slice(0, MAX_PROBLEMS).map((p) => clean(p, 200)),
});

/** A non-negative or negative integer in minor units, or undefined when it is not one. */
function minor(s: string): bigint | undefined {
  return /^-?\d{1,60}$/.test(s) ? BigInt(s) : undefined;
}

async function chainCheck(src: AuditSources): Promise<CheckResult> {
  const r = await src.verifyChain();
  return r.ok
    ? outcome("audit-chain", `${r.entries} entries verified`, [])
    : outcome("audit-chain", "", [`broken at entry ${r.brokenAt}: ${r.reason}`]);
}

async function receiptCheck(src: AuditSources): Promise<CheckResult> {
  const writes = await src.externalWrites();
  const receipts = new Map((await src.receipts()).map((r) => [r.id, r]));
  const problems: string[] = [];
  const usedBy = new Map<string, number>();
  for (const w of writes) {
    const label = `write #${w.seq} (${w.tool})`;
    const r = w.receiptId === undefined ? undefined : receipts.get(w.receiptId);
    if (!r) {
      problems.push(`${label} has no receipt`);
      continue;
    }
    if (r.tool !== w.tool || r.argsHash !== w.argsHash) {
      problems.push(`${label} does not match its receipt ${r.id}`);
    }
    if (!r.usedAt) problems.push(`${label}: receipt ${r.id} was never consumed`);
    const prev = usedBy.get(r.id);
    if (prev !== undefined)
      problems.push(`receipt ${r.id} was used by write #${prev} and #${w.seq}`);
    usedBy.set(r.id, w.seq);
  }
  for (const r of receipts.values()) {
    if (r.usedAt && !usedBy.has(r.id))
      problems.push(`receipt ${r.id} was consumed with no write on record`);
  }
  return outcome("receipts", `${writes.length} writes matched`, problems);
}

async function budgetCheck(src: AuditSources): Promise<CheckResult> {
  const envelopes = await src.budgets();
  const problems: string[] = [];
  for (const e of envelopes) {
    const alloc = minor(e.allocated.amountMinor);
    const spent = minor(e.spent.amountMinor);
    const moved = minor(e.movedNetMinor);
    if (alloc === undefined || spent === undefined || moved === undefined) {
      problems.push(`${e.id}: an amount is not an integer in minor units`);
      continue;
    }
    if (!/^\d{4}-\d{2}$/.test(e.period)) problems.push(`${e.id}: period is not YYYY-MM`);
    if (e.allocated.currency !== e.spent.currency)
      problems.push(`${e.id}: spent and allocated differ in currency`);
    if (alloc < 0n || spent < 0n) problems.push(`${e.id}: a negative amount`);
    if (spent > alloc) problems.push(`${e.id}: spent exceeds what was allocated`);
    // The core may move at most 20% of the original allocation in net, in a month.
    const original = alloc - moved;
    const net = moved < 0n ? -moved : moved;
    if (original <= 0n ? moved !== 0n : net * BPS > original * MONTHLY_NET_LIMIT_BPS) {
      problems.push(`${e.id}: net moves are over the monthly limit`);
    }
  }
  return outcome("budget-invariants", `${envelopes.length} envelopes checked`, problems);
}

async function ledgerCheck(src: AuditSources): Promise<CheckResult> {
  const rows = await src.trialBalance();
  const problems: string[] = [];
  for (const r of rows) {
    const d = minor(r.debitsMinor);
    const c = minor(r.creditsMinor);
    if (d === undefined || c === undefined || d < 0n || c < 0n) {
      problems.push(`${r.currency}: a total is not a non-negative integer`);
    } else if (d !== c) {
      problems.push(
        `${r.currency}: debits and credits differ by ${(d > c ? d - c : c - d).toString()}`,
      );
    }
  }
  return outcome("ledger-balance", `${rows.length} currencies balance`, problems);
}

const RUNNERS: Record<AuditCheckId, (s: AuditSources) => Promise<CheckResult>> = {
  "audit-chain": chainCheck,
  receipts: receiptCheck,
  "budget-invariants": budgetCheck,
  "ledger-balance": ledgerCheck,
};
/**
 * Run every check. A source that throws or returns nonsense makes that check `error`, which fails
 * the audit: an audit that could not look is not a clean audit. Takes no selection and no options.
 */
export async function runAuditChecks(src: AuditSources, now: () => Date): Promise<AuditReport> {
  const checks: CheckResult[] = [];
  for (const id of AUDIT_CHECK_IDS) {
    try {
      checks.push(await RUNNERS[id](src));
    } catch (e) {
      checks.push({
        id,
        title: TITLES[id],
        status: "error",
        detail: "the check could not run",
        problems: [clean(e instanceof Error ? e.message : "unknown error", 200)],
      });
    }
  }
  return { ok: checks.every((c) => c.status === "pass"), at: now().toISOString(), checks };
}

/** What `hades audit` exits with: 0 only when every check passed. */
export const auditExitCode = (r: AuditReport): 0 | 1 =>
  r.ok && r.checks.length === AUDIT_CHECK_IDS.length ? 0 : 1;

export function formatAuditReport(r: AuditReport): string {
  const lines = [`Audit ${r.ok ? "passed" : "FAILED"} at ${r.at}`];
  for (const c of r.checks) {
    lines.push(
      `${c.status === "pass" ? "PASS" : c.status === "fail" ? "FAIL" : "ERROR"}  ${c.title}: ${c.detail}`,
    );
    for (const p of c.problems) lines.push(`      - ${p}`);
  }
  return lines.join("\n");
}
