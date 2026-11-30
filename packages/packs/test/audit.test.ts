import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AUDIT_CHECK_IDS,
  auditExitCode,
  formatAuditReport,
  runAuditChecks,
  type AuditSources,
} from "../src/index";

const now = () => new Date("2026-06-01T09:00:00.000Z");
const H = "a".repeat(64);

/** Sources that are all consistent; each test breaks one thing. */
const good = (over: Partial<AuditSources> = {}): AuditSources => ({
  verifyChain: () => ({ ok: true, entries: 42 }),
  externalWrites: () => [
    { seq: 7, tool: "github.pr.draft", argsHash: H, receiptId: "rcpt_1" },
    { seq: 9, tool: "github.pr.draft", argsHash: "b".repeat(64), receiptId: "rcpt_2" },
  ],
  receipts: () => [
    { id: "rcpt_1", tool: "github.pr.draft", argsHash: H, usedAt: "2026-06-01T08:00:00Z" },
    {
      id: "rcpt_2",
      tool: "github.pr.draft",
      argsHash: "b".repeat(64),
      usedAt: "2026-06-01T08:30:00Z",
    },
    { id: "rcpt_3", tool: "git.push", argsHash: "c".repeat(64) },
  ],
  budgets: () => [
    {
      id: "software-development:2026-06",
      period: "2026-06",
      allocated: { amountMinor: "100000000", currency: "USD" },
      spent: { amountMinor: "25000000", currency: "USD" },
      movedNetMinor: "10000000",
    },
  ],
  trialBalance: () => [{ currency: "USD", debitsMinor: "500", creditsMinor: "500" }],
  ...over,
});

const run = (over?: Partial<AuditSources>) => runAuditChecks(good(over), now);
const failing = (r: Awaited<ReturnType<typeof run>>) =>
  r.checks.filter((c) => c.status !== "pass").map((c) => c.id);

describe("audit checks", () => {
  it("pass on consistent data, in a fixed order, and exit 0", async () => {
    const r = await run();
    expect(r.ok).toBe(true);
    expect(r.checks.map((c) => c.id)).toEqual([...AUDIT_CHECK_IDS]);
    expect(r.checks.every((c) => c.status === "pass" && c.problems.length === 0)).toBe(true);
    expect(r.at).toBe("2026-06-01T09:00:00.000Z");
    expect(auditExitCode(r)).toBe(0);
    expect(formatAuditReport(r)).toMatch(/^Audit passed/);
  });

  it("the audit chain: a break fails the audit with where it broke", async () => {
    const r = await run({
      verifyChain: () => ({ ok: false, brokenAt: 17, reason: "hash mismatch" }),
    });
    expect(failing(r)).toEqual(["audit-chain"]);
    expect(r.checks[0]?.problems[0]).toBe("broken at entry 17: hash mismatch");
    expect(auditExitCode(r)).toBe(1);
    expect(formatAuditReport(r)).toMatch(/^Audit FAILED/);
  });

  it("receipts: a write with no receipt, a mismatch, a reuse and an orphan each fail", async () => {
    const cases: Partial<AuditSources>[] = [
      { externalWrites: () => [{ seq: 1, tool: "github.pr.draft", argsHash: H }] },
      {
        externalWrites: () => [{ seq: 1, tool: "github.pr.draft", argsHash: H, receiptId: "nope" }],
      },
      {
        externalWrites: () => [
          { seq: 1, tool: "github.pr.draft", argsHash: "d".repeat(64), receiptId: "rcpt_1" },
        ],
      },
      { externalWrites: () => [{ seq: 1, tool: "git.push", argsHash: H, receiptId: "rcpt_1" }] },
      {
        externalWrites: () => [
          { seq: 1, tool: "github.pr.draft", argsHash: H, receiptId: "rcpt_1" },
          { seq: 2, tool: "github.pr.draft", argsHash: H, receiptId: "rcpt_1" },
        ],
      },
      { externalWrites: () => [] },
      { receipts: () => [{ id: "rcpt_1", tool: "github.pr.draft", argsHash: H }] },
    ];
    for (const [i, c] of cases.entries()) {
      const r = await run(c);
      expect(failing(r), `case ${i}`).toEqual(["receipts"]);
    }
  });

  it("budgets: overspend, a move over the 20% limit and malformed amounts each fail", async () => {
    const env = (over: Record<string, unknown>) => ({
      id: "ops:2026-06",
      period: "2026-06",
      allocated: { amountMinor: "100", currency: "USD" },
      spent: { amountMinor: "10", currency: "USD" },
      movedNetMinor: "0",
      ...over,
    });
    const bad = [
      env({ spent: { amountMinor: "101", currency: "USD" } }),
      env({ movedNetMinor: "40" }), // original 60, so 20% is 12
      env({ movedNetMinor: "-30", allocated: { amountMinor: "70", currency: "USD" } }),
      env({ allocated: { amountMinor: "1e3", currency: "USD" } }),
      env({ spent: { amountMinor: "-1", currency: "USD" } }),
      env({ spent: { amountMinor: "10", currency: "EUR" } }),
      env({ period: "June" }),
      env({
        allocated: { amountMinor: "0", currency: "USD" },
        spent: { amountMinor: "0", currency: "USD" },
        movedNetMinor: "5",
      }),
    ];
    for (const [i, e] of bad.entries()) {
      expect(failing(await run({ budgets: () => [e] })), `case ${i}`).toEqual([
        "budget-invariants",
      ]);
    }
    // Exactly at the limit is fine: original 100, net 20.
    const edge = env({ allocated: { amountMinor: "120", currency: "USD" }, movedNetMinor: "20" });
    expect((await run({ budgets: () => [edge] })).ok).toBe(true);
  });

  it("the ledger: any currency whose sides differ fails, and any balanced set passes", async () => {
    const off = await run({
      trialBalance: () => [{ currency: "USD", debitsMinor: "500", creditsMinor: "499" }],
    });
    expect(failing(off)).toEqual(["ledger-balance"]);
    expect(off.checks[3]?.problems[0]).toBe("USD: debits and credits differ by 1");
    expect(
      failing(
        await run({
          trialBalance: () => [{ currency: "USD", debitsMinor: "x", creditsMinor: "1" }],
        }),
      ),
    ).toEqual(["ledger-balance"]);
    fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.tuple(fc.constantFrom("USD", "EUR", "JPY"), fc.bigInt({ min: 0n, max: 10n ** 30n })),
          { maxLength: 6 },
        ),
        fc.bigInt({ min: 1n, max: 1000n }),
        async (rows, skew) => {
          const balanced = rows.map(([currency, n]) => ({
            currency,
            debitsMinor: n.toString(),
            creditsMinor: n.toString(),
          }));
          const a = await run({ trialBalance: () => balanced });
          const unbalanced = balanced.length
            ? [
                {
                  ...balanced[0]!,
                  creditsMinor: (BigInt(balanced[0]!.creditsMinor) + skew).toString(),
                },
                ...balanced.slice(1),
              ]
            : [];
          const b = await run({ trialBalance: () => unbalanced });
          return a.ok && (unbalanced.length === 0 ? b.ok : !b.ok);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("a source that throws or answers nonsense is an error, which fails the audit", async () => {
    const r = await run({
      verifyChain: () => {
        throw new Error("database is locked");
      },
      budgets: () => Promise.reject(new Error("no connection")),
      trialBalance: () => undefined as never,
    });
    expect(r.checks.map((c) => c.status)).toEqual(["error", "pass", "error", "error"]);
    expect(r.ok).toBe(false);
    expect(auditExitCode(r)).toBe(1);
    expect(r.checks[0]?.problems).toEqual(["database is locked"]);
  });

  it("cannot be skipped: the list is frozen, the function takes no selection and a short report never exits 0", async () => {
    expect(Object.isFrozen(AUDIT_CHECK_IDS)).toBe(true);
    expect(AUDIT_CHECK_IDS).toEqual([
      "audit-chain",
      "receipts",
      "budget-invariants",
      "ledger-balance",
    ]);
    expect(runAuditChecks.length).toBe(2);
    const r = await run();
    expect(auditExitCode({ ...r, checks: r.checks.slice(0, 3) })).toBe(1);
    expect(auditExitCode({ ...r, ok: false })).toBe(1);
  });

  it("limits and cleans what it reports", async () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ seq: i, tool: "t", argsHash: H }));
    const r = await run({ externalWrites: () => many, receipts: () => [] });
    expect(r.checks[1]?.problems).toHaveLength(20);
    expect(r.checks[1]?.detail).toBe("50 problem(s)");
  });
});
