import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as finance from "@hades/finance";
import { AuditLog, Db, KeyRing, verifyAuditJsonl } from "@hades/vault";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AUDIT_CHECK_IDS,
  auditExitCode,
  formatAuditReport,
  runAuditChecks,
  type AuditSources,
  type ChainResult,
  type TrialBalanceRow,
} from "../src/index";

/**
 * The deterministic audit checks, run against the real audit chain of `@hades/vault` and the real
 * ledger of `@hades/finance` instead of hand-built data. The receipts and budget sources are still
 * empty lists here: nothing in this package can reach the gateway's receipts or org's envelopes
 * without importing them, and `hades audit` (the CLI) is what wires all four.
 */
let dir: string;
let db: Db;
let log: AuditLog;
let tick: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hv-packs-audit-"));
  db = Db.open(join(dir, "vault.sqlite"));
  tick = 0;
  log = new AuditLog({
    db,
    keys: new KeyRing(Buffer.alloc(32, 11), "e".repeat(32)),
    checkpointEvery: 5,
    now: () => new Date(Date.UTC(2026, 0, 1) + tick++ * 1000),
  });
});
afterEach(() => {
  if (db.isOpen) db.close();
  rmSync(dir, { recursive: true, force: true });
});

const NOW = () => new Date("2026-12-01T00:00:00Z");

async function fill(n: number): Promise<void> {
  for (let i = 1; i <= n; i++) {
    await log.append({ actor: "vaultd", action: "test.event", subject: `thing-${i}`, data: { i } });
  }
}

/** The finance ledger's trial balance, in the shape the audit check reads. */
function ledgerRows(ledger: finance.Ledger): TrialBalanceRow[] {
  return finance.trialBalance(ledger, { asOf: "2026-10-31" }).totals.map((t) => ({
    currency: t.currency,
    debitsMinor: t.debitMinor.toString(),
    creditsMinor: t.creditMinor.toString(),
  }));
}

const sources = (over: Partial<AuditSources> = {}): AuditSources => ({
  verifyChain: () => log.verifyChain() as ChainResult,
  externalWrites: () => [],
  receipts: () => [],
  budgets: () => [],
  trialBalance: () => ledgerRows(finance.buildSampleLedger()),
  ...over,
});

describe("the audit checks against the real vault chain and the real ledger", () => {
  it("pass on an honest chain and a real ledger, and the exit code is 0", async () => {
    await fill(7);
    const report = await runAuditChecks(sources(), NOW);
    expect(report.checks.map((c) => c.id)).toEqual([...AUDIT_CHECK_IDS]);
    expect(report.checks.find((c) => c.id === "audit-chain")).toMatchObject({
      status: "pass",
      detail: "7 entries verified",
    });
    expect(report.checks.find((c) => c.id === "ledger-balance")?.status).toBe("pass");
    expect(report.ok).toBe(true);
    expect(auditExitCode(report)).toBe(0);
    expect(formatAuditReport(report)).toMatch(/Audit passed/);
  });

  it("fail when an entry of the exported chain was changed, and the exit code is 1", async () => {
    await fill(7);
    const lines = log.exportJsonl().split("\n").filter(Boolean);
    const entry = JSON.parse(lines[2]!) as { data: { i: number } };
    entry.data.i = 999;
    lines[2] = JSON.stringify(entry);
    const tampered = `${lines.join("\n")}\n`;
    const report = await runAuditChecks(
      sources({ verifyChain: () => verifyAuditJsonl(tampered) as ChainResult }),
      NOW,
    );
    const chain = report.checks.find((c) => c.id === "audit-chain")!;
    expect(chain.status).toBe("fail");
    expect(chain.problems.join(" ")).toMatch(/broken at entry 3/);
    expect(report.ok).toBe(false);
    expect(auditExitCode(report)).toBe(1);
  });

  it("the ledger check reads what the finance engine itself reports, per currency", async () => {
    await fill(1);
    const ledger = finance.buildSampleLedger();
    const rows = ledgerRows(ledger);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.debitsMinor).toBe(r.creditsMinor);
    // A row that does not balance, as a failing source would report it, fails the audit.
    const bad = rows.map((r) => ({ ...r, creditsMinor: (BigInt(r.creditsMinor) + 1n).toString() }));
    const report = await runAuditChecks(sources({ trialBalance: () => bad }), NOW);
    expect(report.checks.find((c) => c.id === "ledger-balance")?.status).toBe("fail");
    expect(auditExitCode(report)).toBe(1);
  });

  it("a source that cannot run fails the audit rather than skipping the check", async () => {
    await fill(1);
    const report = await runAuditChecks(
      sources({
        trialBalance: () => {
          throw new Error("ledger unavailable");
        },
      }),
      NOW,
    );
    expect(report.checks.find((c) => c.id === "ledger-balance")?.status).toBe("error");
    expect(auditExitCode(report)).toBe(1);
  });

  it("the pack's skills still name exactly these four checks", () => {
    expect(AUDIT_CHECK_IDS).toEqual([
      "audit-chain",
      "receipts",
      "budget-invariants",
      "ledger-balance",
    ]);
  });
});
