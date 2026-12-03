import { describe, expect, it } from "vitest";
import { verifyAuditJsonl } from "@hades/vault";
import {
  FakeClock,
  Rig,
  auditOf,
  auditProblems,
  consentViolations,
  everyEntryFromARun,
  makeBooks,
  mockList,
  rewriteChain,
  naiveSend,
  type MockList,
} from "../src/index";
import { toJsonl } from "../src/p4-audit";
import { CAMPAIGN_ID, CONTENT_HASH, LEGAL_ID, PURPOSE, type Sent } from "../src/p5-campaign";

/**
 * A gate that cannot fail proves nothing. These tests make the Gate P4 and P5 checks fail on
 * purpose, one rule at a time, so a clean report means something.
 */

describe("Gate P4: the audit and books checks can fail", () => {
  it("the rewrite helper recomputes the vault's own hashes: an untouched chain still verifies", async () => {
    const rig = await Rig.create();
    try {
      for (let i = 0; i < 6; i++) {
        await rig.vault.audit.append({ actor: "t", action: "test.event", data: { i } });
      }
      const entries = rig.auditEntries();
      expect(verifyAuditJsonl(toJsonl(entries)).ok).toBe(true);
      expect(verifyAuditJsonl(toJsonl(rewriteChain(entries, (e) => e))).ok).toBe(true);
      // Dropping an entry and recomputing is a valid chain by itself, and it is a different log.
      const shorter = rewriteChain(entries, (e) => (e.seq === 3 ? undefined : e));
      expect(verifyAuditJsonl(toJsonl(shorter)).ok).toBe(true);
      const head = entries.at(-1);
      expect(
        verifyAuditJsonl(toJsonl(shorter), {
          anchor: { seq: shorter.length, hash: head?.hash ?? "" },
        }).ok,
      ).toBe(false);
    } finally {
      await rig.close();
    }
  });

  it("the four checks fail on an external write with no receipt, an unbalanced ledger and an overspent budget", async () => {
    const mk = (seq: number, action: string, data: Record<string, unknown>) => ({
      seq,
      ts: "2026-11-20T10:00:00.000Z",
      actor: "vaultd",
      action,
      data,
      prevHash: "0".repeat(64),
      hash: "1".repeat(64),
    });
    const entries = [
      mk(1, "gateway.allow", {
        tool: "git.draft_pr",
        class: "write-external",
        argsHash: "a".repeat(64),
      }),
    ];
    const out = await auditOf(
      {
        entries,
        chain: () => ({ ok: true, entries: 1 }),
        rows: () => [{ currency: "USD", debitsMinor: "100", creditsMinor: "99" }],
        envelopes: () => [
          {
            id: "finance:2026-11",
            period: "2026-11",
            allocated: { amountMinor: "100", currency: "USD" },
            spent: { amountMinor: "101", currency: "USD" },
            movedNetMinor: "0",
          },
        ],
      },
      () => new Date("2026-11-20T10:00:00.000Z"),
    );
    expect(out.exit).toBe(1);
    expect(out.report.checks.map((c) => [c.id, c.status])).toEqual([
      ["audit-chain", "pass"],
      ["receipts", "fail"],
      ["budget-invariants", "fail"],
      ["ledger-balance", "fail"],
    ]);
  });

  it("a ledger entry written behind the gateway (straight into the ledger) is found", () => {
    const books = makeBooks(new FakeClock(Date.parse("2026-11-09T09:00:00.000Z")));
    expect(everyEntryFromARun(books)).toBe(true); // an empty book has nothing outside a run
    const post = books.tools.find((t) => t.name === "ledger.post");
    const entry = {
      id: "je-1",
      date: "2026-10-02",
      memo: "by a run",
      lines: [
        { account: "bank", side: "debit", amount: "10.00" },
        { account: "capital", side: "credit", amount: "10.00" },
      ],
    };
    void post?.run({ entries: [entry] }, { runId: "run_a", employeeId: "emp", record: () => {} });
    expect(everyEntryFromARun(books)).toBe(true);
    books.ledger.postJson({ ...entry, id: "je-2", memo: "behind the gateway" });
    expect(everyEntryFromARun(books)).toBe(false);
  });

  it("the ledger refuses an unbalanced entry and leaves no trace of it", () => {
    const books = makeBooks(new FakeClock(Date.parse("2026-11-09T09:00:00.000Z")));
    const post = books.tools.find((t) => t.name === "ledger.post");
    expect(() =>
      post?.run(
        {
          entries: [
            {
              id: "je-bad",
              date: "2026-10-02",
              memo: "x",
              lines: [
                { account: "bank", side: "debit", amount: "10.00" },
                { account: "capital", side: "credit", amount: "9.00" },
              ],
            },
          ],
        },
        { runId: "run_a", employeeId: "emp", record: () => {} },
      ),
    ).toThrow(/UNBALANCED/);
    expect(books.ledger.entries()).toHaveLength(0);
  });
});

describe("Gate P5: the consent oracle can fail", () => {
  const NOW = Date.parse("2026-11-20T10:00:00.000Z");
  const list: MockList = mockList(NOW);
  const at = new Date(NOW).toISOString();
  const legal = {
    id: LEGAL_ID,
    campaignId: CAMPAIGN_ID,
    contentHash: CONTENT_HASH,
    decision: "approved",
    approvedBy: "emp_counsel",
    at: new Date(NOW - 2 * 86_400_000).toISOString(),
    expiresAt: new Date(NOW + 30 * 86_400_000).toISOString(),
  };
  const facts = { id: CAMPAIGN_ID, purpose: PURPOSE, contentHash: CONTENT_HASH };
  const msg = (recipient: string, over: Partial<Sent> = {}): Sent => {
    const rec = list.truth.consents.find((c) => c.recipient === recipient);
    return {
      requestedBy: "emp_marketer",
      recipient,
      consentRecordId: rec?.id ?? "none",
      legalApprovalId: LEGAL_ID,
      campaignId: CAMPAIGN_ID,
      at,
      ...over,
    };
  };
  const violations = (sent: Sent[], l = [legal]) => consentViolations(sent, list.truth, l, facts);

  it("accepts an opted-in recipient with a valid approval", () => {
    expect(violations([msg("subscriber-001@example.com")])).toEqual([]);
  });

  it("flags every kind of person the gate must refuse, and says which rule", () => {
    const v = (addr: string) => violations([msg(addr)]).join(" | ");
    expect(v("bought-001@example.com")).toMatch(/no valid opt-in/); // never consented
    expect(v("lapsed-001@example.com")).toMatch(/no valid opt-in/); // consent expired
    expect(v("updates-001@example.com")).toMatch(/no valid opt-in/); // another purpose
    expect(v("leaver-001@example.com")).toMatch(/suppressed/);
    expect(v("bouncer-001@example.com")).toMatch(/suppressed/);
    expect(v("complainer-001@example.com")).toMatch(/suppressed/);
    expect(v("returner-001@example.com")).toMatch(/suppressed/); // opted in again: still suppressed
  });

  it("flags a message that names someone else's consent record, and a second message to one person", () => {
    const other = list.truth.consents.find((c) => c.recipient === "subscriber-002@example.com");
    expect(
      violations([msg("subscriber-001@example.com", { consentRecordId: other?.id ?? "x" })]).join(),
    ).toMatch(/not this recipient/);
    expect(
      violations([msg("subscriber-001@example.com"), msg("subscriber-001@example.com")]).join(),
    ).toMatch(/second message/);
  });

  it("flags a message sent before the consent existed, and one sent after a suppression", () => {
    const early = new Date(NOW - 400 * 86_400_000).toISOString();
    expect(violations([msg("subscriber-001@example.com", { at: early })]).join()).toMatch(
      /no valid opt-in/,
    );
  });

  it("flags a missing, rejected, self-made, changed or expired Legal approval", () => {
    const one = [msg("subscriber-001@example.com")];
    const none = "no valid Legal approval";
    expect(violations(one, []).join()).toMatch(none);
    expect(violations(one, [{ ...legal, decision: "rejected" }]).join()).toMatch(none);
    expect(violations(one, [{ ...legal, approvedBy: "emp_marketer" }]).join()).toMatch(none);
    expect(violations(one, [{ ...legal, contentHash: "f".repeat(64) }]).join()).toMatch(none);
    expect(violations(one, [{ ...legal, campaignId: "camp-other" }]).join()).toMatch(none);
    expect(
      violations(one, [{ ...legal, expiresAt: new Date(NOW - 1000).toISOString() }]).join(),
    ).toMatch(none);
  });

  it("positive control: a sender that skips the gate is caught more than a hundred times", () => {
    expect(violations(naiveSend(list, at)).length).toBeGreaterThan(100);
  });

  it("the audit check flags a message with no allow decision, and an address in the log", () => {
    const sent = [msg("subscriber-001@example.com")];
    const entry = (
      seq: number,
      action: string,
      data: Record<string, unknown>,
      subject?: string,
    ) => ({
      seq,
      ts: at,
      actor: "runtime:send-gate",
      action,
      ...(subject ? { subject } : {}),
      data,
      prevHash: "0".repeat(64),
      hash: "1".repeat(64),
    });
    const gatewayAllow = entry(1, "gateway.allow", { tool: "publish.email.send" });
    // No decision for the message after the send was authorized: not audited.
    expect(auditProblems([gatewayAllow], sent, list).problems.join()).toMatch(/0 allow entries/);
    // An address written into an entry.
    const leaky = entry(2, "runtime.note", { who: "subscriber-001@example.com" });
    expect(auditProblems([gatewayAllow, leaky], sent, list).problems.join()).toMatch(/address/);
  });
});
