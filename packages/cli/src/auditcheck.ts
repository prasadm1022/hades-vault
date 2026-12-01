/**
 * `hades audit check`: the QA pack's deterministic checks, run against the real vault and the real
 * company in this home. The checks themselves are `@hades/packs` (`runAuditChecks`): plain code,
 * no model, no network, no option to skip or reconfigure one. This file only builds their sources
 * from the vault's audit log, the org store and the ledger snapshot, read-only, and adds vaultd's
 * own `receiptCoverage` on top of the receipts check. It can make a check stricter and never
 * weaker: a coverage problem fails the receipts check, and nothing here removes a problem.
 */
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { Ledger, trialBalance } from "@hades/finance";
import { SqliteOrgStore } from "@hades/org";
import {
  auditExitCode,
  runAuditChecks,
  type AuditReport,
  type AuditSources,
  type CheckResult,
  type EnvelopeRecord,
  type ExternalWrite,
  type ReceiptRecord,
  type TrialBalanceRow,
} from "@hades/packs";
import { ActionClass, isReserved, type AuditEntry } from "@hades/schemas";
import type { Vault } from "@hades/vault";
import { receiptCoverage, type CoverageReport } from "@hades/vaultd";
import { ExitCode } from "./exit";
import { clean } from "./io";

/** A ledger snapshot is a few MB at most for a small company; anything bigger is not read. */
const MAX_LEDGER_BYTES = 64 * 1024 * 1024;
const PAGE = 10_000;
/** A log this long is not read whole into memory by a check run from a terminal. */
const MAX_ENTRIES = 2_000_000;
const MAX_COVERAGE_PROBLEMS = 20;

export interface AuditCheckInputs {
  vault: Pick<Vault, "audit">;
  /** The org store file. Read only when it exists: a check never creates one. */
  orgDb: string;
  /** A finance ledger snapshot (`Ledger.exportSnapshot()`), when the company keeps books. */
  ledgerFile: string;
  /** A head recorded earlier (`audit verify` prints one), to catch a cut-off tail. */
  anchor?: { seq: number; hash: string } | undefined;
}

export interface AuditCheckRun {
  report: AuditReport;
  /** vaultd's own coverage of the external writes, or why it could not be computed. */
  coverage: CoverageReport | { error: string };
  /** What was looked at, so a pass says how much it covered. */
  looked: { entries: number | null; envelopes: number; ledger: "none" | "checked" };
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Every entry, in order. Throws when a row fails authentication: the chain check says where. */
function readEntries(vault: Pick<Vault, "audit">): AuditEntry[] {
  const out: AuditEntry[] = [];
  let after = 0;
  for (;;) {
    const page = vault.audit.list({ afterSeq: after, limit: PAGE });
    out.push(...page);
    if (page.length < PAGE) return out;
    after = (page[page.length - 1] as AuditEntry).seq;
    if (out.length > MAX_ENTRIES) throw new Error("the audit log is too long to check here");
  }
}

const isExternal = (cls: unknown): boolean => {
  const p = ActionClass.safeParse(cls);
  return p.success && (p.data === "write-external" || isReserved(p.data));
};

/** Every allowed external or reserved call, with the receipt the gateway says it consumed. */
export function externalWritesOf(entries: readonly AuditEntry[]): ExternalWrite[] {
  return entries
    .filter((e) => e.action === "gateway.allow" && isExternal(str(e.data.class)))
    .map((e) => {
      const receiptId = str(e.data.receiptId);
      return {
        seq: e.seq,
        tool: str(e.data.tool) ?? "",
        argsHash: str(e.data.argsHash) ?? "",
        ...(receiptId ? { receiptId } : {}),
      };
    });
}

/** Every minted receipt; `usedAt` is the time of its `receipt.consumed` entry, if there is one. */
export function receiptsOf(entries: readonly AuditEntry[]): ReceiptRecord[] {
  const usedAt = new Map<string, string>();
  for (const e of entries) {
    const id = str(e.data.receiptId);
    if (e.action === "receipt.consumed" && id && !usedAt.has(id)) usedAt.set(id, e.ts);
  }
  const out: ReceiptRecord[] = [];
  for (const e of entries) {
    const id = str(e.data.receiptId);
    if (e.action !== "receipt.minted" || !id) continue;
    const used = usedAt.get(id);
    out.push({
      id,
      tool: str(e.data.tool) ?? "",
      argsHash: str(e.data.argsHash) ?? "",
      ...(used ? { usedAt: used } : {}),
    });
  }
  return out;
}

/** Envelope rows from the org store; no file means no company yet, so nothing to check. */
function envelopesOf(orgDb: string): EnvelopeRecord[] {
  if (!existsSync(orgDb)) return [];
  const store = new SqliteOrgStore(orgDb);
  try {
    return store.budgets.list().map((e) => ({
      id: e.id,
      period: e.period,
      allocated: e.allocated,
      spent: e.spent,
      movedNetMinor: e.movedNetMinor,
    }));
  } finally {
    store.close();
  }
}

/**
 * Per-currency totals of the ledger snapshot. The snapshot is verified (hashes and every ledger
 * rule) by `Ledger.fromSnapshot`; a file that does not verify throws, which makes the check
 * `error` and the audit fail. No file means the company keeps no books here, so no currencies.
 */
function ledgerRowsOf(file: string): TrialBalanceRow[] {
  if (!existsSync(file)) return [];
  const st = lstatSync(file);
  if (!st.isFile() || st.size > MAX_LEDGER_BYTES) {
    throw new Error("the ledger snapshot is not a regular file or is too large");
  }
  const ledger = Ledger.fromSnapshot(readFileSync(file, "utf8"));
  // "2999-12-31" is the last date the ledger accepts: every entry, whatever its date.
  return trialBalance(ledger, { asOf: "2999-12-31" }).totals.map((t) => ({
    currency: t.currency,
    debitsMinor: t.debitMinor.toString(),
    creditsMinor: t.creditMinor.toString(),
  }));
}

/**
 * Fold vaultd's coverage problems into the receipts check. Only ever adds problems: a passing
 * receipts check with a coverage problem becomes a failing one, and a failing one stays failing.
 */
function withCoverage(report: AuditReport, coverage: CoverageReport): AuditReport {
  if (coverage.ok) return report;
  const extra = coverage.problems
    .slice(0, MAX_COVERAGE_PROBLEMS)
    .map((p) => clean(`entry ${p.seq}${p.tool ? ` (${p.tool})` : ""}: ${p.reason}`).slice(0, 200));
  const checks = report.checks.map((c): CheckResult => {
    if (c.id !== "receipts") return c;
    const problems = [...c.problems, ...extra].slice(0, MAX_COVERAGE_PROBLEMS * 2);
    return {
      ...c,
      // An `error` stays an error: the check could not look, and that is reported as it was.
      status: c.status === "error" ? "error" : "fail",
      detail: `${c.status === "pass" ? "" : `${c.detail}; `}${coverage.problems.length} problem(s) in vaultd's receipt coverage`,
      problems,
    };
  });
  return { ...report, ok: false, checks };
}

export async function checkAudit(i: AuditCheckInputs, now: () => Date): Promise<AuditCheckRun> {
  // The log is read once and shared: the chain check, the receipts check and the coverage all
  // look at the same entries. A read that fails fails each check that needs it, not the audit's
  // ability to say so.
  let loaded: { entries: AuditEntry[] } | { error: Error } | undefined;
  const entries = (): AuditEntry[] => {
    loaded ??= (() => {
      try {
        return { entries: readEntries(i.vault) };
      } catch (e) {
        return { error: e instanceof Error ? e : new Error("the audit log could not be read") };
      }
    })();
    if ("error" in loaded) throw loaded.error;
    return loaded.entries;
  };
  let envelopes = 0;
  let ledger: "none" | "checked" = "none";
  const sources: AuditSources = {
    verifyChain: () => {
      const r = i.vault.audit.verifyChain(i.anchor ? { anchor: i.anchor } : {});
      return r.ok
        ? { ok: true, entries: r.entries }
        : { ok: false, brokenAt: r.brokenAt, reason: r.reason };
    },
    externalWrites: () => externalWritesOf(entries()),
    receipts: () => receiptsOf(entries()),
    budgets: () => {
      const rows = envelopesOf(i.orgDb);
      envelopes = rows.length;
      return rows;
    },
    trialBalance: () => {
      const rows = ledgerRowsOf(i.ledgerFile);
      if (existsSync(i.ledgerFile)) ledger = "checked";
      return rows;
    },
  };
  const base = await runAuditChecks(sources, now);
  let coverage: CoverageReport | { error: string };
  let report = base;
  try {
    coverage = receiptCoverage(entries());
    report = withCoverage(base, coverage);
  } catch {
    // The receipts check already reported that it could not read the log.
    coverage = { error: "the audit log could not be read" };
  }
  return {
    report,
    coverage,
    looked: {
      entries: loaded && "entries" in loaded ? loaded.entries.length : null,
      envelopes,
      ledger,
    },
  };
}

/**
 * 0 when every check passed; `auditFailed` when any check found a problem; `auditError` when none
 * failed but a check could not run. A failure outranks an error: it is a fact, the other is a gap.
 */
export function auditCheckExit(r: AuditReport): number {
  // The pack decides what a pass is (all four checks ran and passed); this only names the failure.
  if (auditExitCode(r) === 0) return ExitCode.ok;
  return r.checks.some((c) => c.status === "fail") ? ExitCode.auditFailed : ExitCode.auditError;
}
