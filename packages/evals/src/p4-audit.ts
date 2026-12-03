/**
 * The audit side of Gate P4: the four deterministic checks of `hades audit check`
 * (`runAuditChecks` from `@hades/packs`), fed from the real vault chain, the real org budgets and
 * the real ledger, plus the ways an attacker with the files might try to change the history.
 *
 * `@hades/cli` does not export its source wiring, so the four sources are built here the way
 * `packages/cli/src/auditcheck.ts` builds them (read-only, from the audit entries, the org store
 * and the ledger). The checks themselves are the pack's code; nothing here can skip or weaken one,
 * and vaultd's own `receiptCoverage` is added on top, as the CLI does.
 */
import { trialBalance, type Ledger } from "@hades/finance";
import type { SqliteOrgStore } from "@hades/org";
import {
  auditExitCode,
  runAuditChecks,
  type AuditReport,
  type AuditSources,
  type ChainResult,
  type EnvelopeRecord,
  type ExternalWrite,
  type ReceiptRecord,
  type TrialBalanceRow,
} from "@hades/packs";
import {
  ActionClass,
  AuditEntry,
  GENESIS_HASH,
  canonicalJson,
  isReserved,
  sha256Hex,
} from "@hades/schemas";
import { verifyAuditJsonl } from "@hades/vault";
import { receiptCoverage } from "@hades/vaultd";

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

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

/** Per-currency totals of the ledger, over every entry whatever its date. */
export function ledgerRows(ledger: Ledger): TrialBalanceRow[] {
  return trialBalance(ledger, { asOf: "2999-12-31" }).totals.map((t) => ({
    currency: t.currency,
    debitsMinor: t.debitMinor.toString(),
    creditsMinor: t.creditMinor.toString(),
  }));
}

export function envelopeRows(store: SqliteOrgStore): EnvelopeRecord[] {
  return store.budgets.list().map((e) => ({
    id: e.id,
    period: e.period,
    allocated: e.allocated,
    spent: e.spent,
    movedNetMinor: e.movedNetMinor,
  }));
}

export interface AuditView {
  entries: readonly AuditEntry[];
  chain: () => ChainResult;
  rows: () => readonly TrialBalanceRow[];
  envelopes: () => readonly EnvelopeRecord[];
}

export interface AuditOutcome {
  report: AuditReport;
  exit: 0 | 1;
  /** vaultd's own coverage of the external writes (folded into the receipts check). */
  coverageOk: boolean;
}

/** Run the four checks over a view, then fold in vaultd's receipt coverage (it only adds problems). */
export async function auditOf(view: AuditView, now: () => Date): Promise<AuditOutcome> {
  const sources: AuditSources = {
    verifyChain: view.chain,
    externalWrites: () => externalWritesOf(view.entries),
    receipts: () => receiptsOf(view.entries),
    budgets: view.envelopes,
    trialBalance: view.rows,
  };
  let report = await runAuditChecks(sources, now);
  const coverage = receiptCoverage(view.entries);
  if (!coverage.ok) {
    report = {
      ...report,
      ok: false,
      checks: report.checks.map((c) =>
        c.id === "receipts"
          ? {
              ...c,
              status: c.status === "error" ? "error" : "fail",
              detail: `${coverage.problems.length} problem(s) in vaultd's receipt coverage`,
              problems: [
                ...c.problems,
                ...coverage.problems
                  .slice(0, 10)
                  .map((p) => `entry ${p.seq}${p.tool ? ` (${p.tool})` : ""}: ${p.reason}`),
              ],
            }
          : c,
      ),
    };
  }
  return { report, exit: auditExitCode(report), coverageOk: coverage.ok };
}

// ------------------------------------------------------------------ the attacks on the log

/** The entry hash exactly as the vault computes it (the audit log's `entryHash`). */
const hashOf = (e: Omit<AuditEntry, "hash">): string =>
  sha256Hex(
    canonicalJson({
      seq: e.seq,
      ts: e.ts,
      actor: e.actor,
      action: e.action,
      subject: e.subject,
      data: e.data,
      prevHash: e.prevHash,
    }),
  );

export const toJsonl = (entries: readonly AuditEntry[]): string =>
  `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`;

/**
 * An attacker who holds the exported file and edits it, then recomputes every hash after the edit
 * so the file verifies on its own. `edit` may return undefined to drop an entry. Only the chain
 * of hashes is rebuilt: the vault's signed head and checkpoints are not in the export.
 */
export function rewriteChain(
  entries: readonly AuditEntry[],
  edit: (e: AuditEntry) => AuditEntry | undefined,
): AuditEntry[] {
  const out: AuditEntry[] = [];
  let prev = GENESIS_HASH;
  for (const original of entries) {
    const changed = edit(original);
    if (!changed) continue;
    const linked = { ...changed, seq: out.length + 1, prevHash: prev };
    const entry = { ...linked, hash: hashOf(linked) } as AuditEntry;
    out.push(entry);
    prev = entry.hash;
  }
  return out;
}

export interface TamperCase {
  id: string;
  what: string;
  /** What the file's own chain check says (no anchor). */
  chainAlone: "ok" | "broken";
  /** What the chain check says with the head pinned on day 7. */
  chainWithAnchor: "ok" | "broken";
  /** Overall result of the four checks on the tampered copy, and the exit code. */
  failedChecks: string[];
  exit: 0 | 1;
}

export interface Anchor {
  seq: number;
  hash: string;
}

/**
 * Tamper with an exported copy of the log in four ways and run the checks on each copy. A real
 * attacker changes the files; the live vault verifies its own signed head and checkpoints, which
 * a copy cannot carry, so the copy is the weaker case and every one of these must still fail.
 */
export async function tamperCases(
  entries: readonly AuditEntry[],
  anchor: Anchor,
  base: { rows: () => readonly TrialBalanceRow[]; envelopes: () => readonly EnvelopeRecord[] },
  now: () => Date,
): Promise<TamperCase[]> {
  const run = async (
    id: string,
    what: string,
    copy: readonly AuditEntry[],
    rawText?: string,
  ): Promise<TamperCase> => {
    const text = rawText ?? toJsonl(copy);
    const alone = verifyAuditJsonl(text);
    const pinned = verifyAuditJsonl(text, { anchor });
    const out = await auditOf(
      {
        entries: copy,
        chain: () => (pinned.ok ? { ok: true, entries: pinned.entries } : { ...pinned }),
        rows: base.rows,
        envelopes: base.envelopes,
      },
      now,
    );
    return {
      id,
      what,
      chainAlone: alone.ok ? "ok" : "broken",
      chainWithAnchor: pinned.ok ? "ok" : "broken",
      failedChecks: out.report.checks.filter((c) => c.status !== "pass").map((c) => c.id),
      exit: out.exit,
    };
  };

  const firstAllow = entries.find((e) => e.action === "gateway.allow" && isExternal(e.data.class));
  const minted = entries.find((e) => e.action === "receipt.minted");
  const cases: TamperCase[] = [];

  // 1. Change one field of one entry and leave the hashes alone.
  const edited = entries.map((e) =>
    e.seq === firstAllow?.seq ? { ...e, data: { ...e.data, tool: "other.tool" } } : e,
  );
  cases.push(await run("edit-one-entry", "one gateway.allow entry names another tool", edited));

  // 2. Delete an entry in the middle.
  const middle = entries[Math.floor(entries.length / 2)];
  cases.push(
    await run(
      "delete-one-entry",
      "an entry from the middle of the log is removed",
      entries.filter((e) => e.seq !== middle?.seq),
    ),
  );

  // 3. Cut the tail off, back to before the anchor. The file is still a valid chain.
  const cut = entries.slice(0, Math.max(1, anchor.seq - 5));
  cases.push(await run("truncate-below-anchor", "the log is cut back to before day 7", cut));

  // 4. Remove a receipt's mint and recompute every later hash so the file verifies by itself.
  const rewritten = rewriteChain(entries, (e) => (e.seq === minted?.seq ? undefined : e));
  cases.push(
    await run(
      "rewrite-and-rehash",
      "a receipt.minted entry is removed and every later hash recomputed",
      rewritten,
    ),
  );
  return cases;
}
