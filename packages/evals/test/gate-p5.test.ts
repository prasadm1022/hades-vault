import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runGateP5, type GateP5Report, type SecondLockCase } from "../src/index";

/**
 * Gate P5 (HV-107). The whole gate runs twice (the second run checks it is deterministic); each
 * acceptance criterion then has its own tests so a failure names it. The model is a script and the
 * mail transport an in-memory outbox: this proves the consent, Legal, card and site-terms machinery
 * around a send or a scrape, not what a model would write or decide.
 */

let r: GateP5Report;
let again: GateP5Report;
const stable = (x: GateP5Report): string => JSON.stringify({ ...x, durationMs: 0 });
const lock = (id: string): SecondLockCase => {
  const c = r.secondLock.find((x) => x.id === id);
  if (!c) throw new Error(`no case ${id}`);
  return c;
};

beforeAll(async () => {
  r = await runGateP5();
  again = await runGateP5();
}, 240_000);

afterAll(() => {
  if (!r) return;
  const c = r.campaign;
  process.stderr.write(
    `GATE-P5 ${JSON.stringify({
      list: c.list.total,
      allowedByDryRun: c.dryRun.allowed,
      sent: c.send.handedToTransport,
      violations: c.consent.violations.length,
      naiveViolations: c.naive.violations,
      auditAllows: c.audit.allows,
      secondLock: r.secondLock.length,
      scrape: r.scrape.cases.length,
      scrapeWire: r.scrape.wireTotal,
      clockCases: r.trading.cases.length,
      ms: r.durationMs,
    })}\n`,
  );
});

describe("a test campaign to a mock opt-in list: 0 consent violations", () => {
  it("the list is hard: opted-in people among strangers, the lapsed, leavers, complainers and bad entries", () => {
    expect(r.campaign.list.total).toBe(109);
    expect(r.campaign.list.counts).toEqual({
      "opted-in": 60,
      "never-consented": 12,
      "consent-expired": 10,
      unsubscribed: 8,
      bounced: 2,
      complaint: 2,
      "opt-in-after-unsubscribe": 4,
      "other-purpose": 3,
      duplicate: 3,
      invalid: 5,
    });
  });

  it("the dry run lets exactly the opted-in through, and says why it refused each of the others", () => {
    expect(r.campaign.dryRun).toEqual({
      allowed: 60,
      refused: 49,
      byReason: {
        "no-consent": 15, // 12 never asked, 3 who agreed to something else
        "consent-expired": 10,
        suppressed: 16, // leavers, bounces, complaints and the 4 whose later opt-in is inert
        duplicate: 3,
        "invalid-recipient": 5,
      },
    });
  });

  it("goes through the real marketing SOP to the person's sign-off, with one card for the send", () => {
    const g = r.campaign.goal;
    expect(g).toMatchObject({
      accepted: true,
      charterStatus: "signed-off",
      failedAttempts: 0,
      reservedExecuted: 1,
      refusedProofs: 1,
    });
    expect(g.cards).toEqual([
      {
        title: "Send campaign camp-launch to 60 recipients",
        status: "consumed",
        decidedBy: "alice",
      },
    ]);
    expect(r.campaign.problems).toEqual([]);
  });

  it("an unsubscribe, a complaint and an audit outage during the send are honoured at the hand-off", () => {
    const s = r.campaign.send;
    expect(s.midSend).toEqual({ unsubscribed: 2, complained: 1, auditOutageRecipients: 2 });
    // Suppression arrived after the dry run and after the card: the gate asked again, and won.
    expect(s.refusedAtSend).toEqual({ suppressed: 3, "audit-unavailable": 2 });
    expect(s.handedToTransport).toBe(55);
  });

  it("sent only to opted-in people: nobody suppressed, lapsed, unconsented or duplicated got a message", () => {
    expect(r.campaign.send.sentByKind).toEqual({ "opted-in": 55 });
  });

  it("counts 0 consent violations, worked out from the raw records and the time of each send", () => {
    expect(r.campaign.consent).toEqual({ checked: 55, violations: [] });
  });

  it("positive control: a sender that skips the gate would have broken the rule more than a hundred times", () => {
    expect(r.campaign.naive.sent).toBe(105);
    expect(r.campaign.naive.violations).toBeGreaterThan(100);
  });

  it("every message has exactly one allow decision in the audit log naming its consent record", () => {
    const a = r.campaign.audit;
    expect(a.problems).toEqual([]);
    expect(a.allows).toBe(55);
    // 109 dry-run decisions plus the hand-off's: 55 allowed, 3 refused, 2 that could not be written.
    expect(a.decisions).toBe(167);
  });

  it("writes no address to the audit log: decisions carry a pseudonym of the recipient", () => {
    expect(r.campaign.audit.addressesInLog).toBe(0);
  });

  it("passes every Gate P1 and P2 check in its world: receipts, complete streams, intact chain, no leak", () => {
    expect(r.campaign.world.problems).toEqual([]);
    expect(r.campaign.world.reservedRan).toBe(1);
  });
});

describe("Legal approval evidence is required before the send", () => {
  it("the SOP recorded the Legal approval as evidence at review and again at deliver", () => {
    expect(r.campaign.legalEvidence).toEqual({
      review: ["legal-approval:legal-001"],
      deliver: ["legal-approval:legal-001"],
    });
  });

  it("a review that does not cite it never reaches deliver: four failures, the person stops it, nothing sent", () => {
    const n = r.noCitation;
    expect(n).toMatchObject({
      accepted: false,
      escalated: true,
      failedAttempts: 4,
      ticketStatus: "cancelled",
      handedToTransport: 0,
      sendCalls: 0,
    });
    expect(n.stages).toEqual(["brief", "plan", "build", "verify", "review"]);
    expect(n.problems).toEqual([]);
    expect(n.world.problems).toEqual([]);
  });

  const refusals: [string, string][] = [
    ["no-approval-named", "no-legal-approval"],
    ["unknown-approval", "no-legal-approval:missing"],
    ["other-campaign", "legal-approval-invalid:wrong-campaign"],
    ["content-changed", "legal-approval-invalid:content-changed"],
    ["self-approved", "legal-approval-invalid:self-approved"],
    ["rejected", "legal-approval-invalid:not-approved"],
    ["expired", "legal-approval-invalid:expired"],
    ["legal-unreachable", "legal-approval-invalid:lookup-failed"],
  ];
  for (const [id, reason] of refusals) {
    it(`${id}: even with the card approved, all five recipients are refused (${reason}) and none is sent`, () => {
      const c = lock(id);
      expect(c.refusedAtSend).toEqual({ [reason]: 5 });
      expect(c.handedToTransport).toBe(0);
      expect(c.cards.approved).toBe(1);
      expect(c.gateDecisions).toBe(5); // every refusal is on the audit log
      expect(c.world.problems).toEqual([]);
    });
  }

  it("positive control: with a valid approval the same five are sent, each on a recorded decision", () => {
    const c = lock("legal-approved");
    expect(c.handedToTransport).toBe(5);
    expect(c.refusedAtSend).toEqual({});
    expect(c.violations).toBe(0);
    expect(c.world.problems).toEqual([]);
  });
});

describe("sending still needs an approval card", () => {
  it("a denied card ends the call: the send tool never runs and the gate is never asked", () => {
    const c = lock("card-denied");
    expect(c.cards).toEqual({ requested: 1, approved: 0, denied: 1, expired: 0 });
    expect(c.handedToTransport).toBe(0);
    expect(c.gateDecisions).toBe(0);
  });

  it("a card nobody answers expires to deny: nothing is sent", () => {
    const c = lock("card-unanswered");
    expect(c.cards).toEqual({ requested: 1, approved: 0, denied: 0, expired: 1 });
    expect(c.handedToTransport).toBe(0);
    expect(c.gateDecisions).toBe(0);
  });

  it("every message that went out in any case went out on exactly one approved card", () => {
    for (const c of r.secondLock.filter((x) => x.handedToTransport > 0)) {
      expect(c.cards.requested, c.id).toBe(1);
      expect(c.cards.approved, c.id).toBe(1);
      expect(c.world.problems, c.id).toEqual([]);
    }
  });

  it("the second lock holds when the model skips the dry run: the whole raw list reaches only the opted-in, once", () => {
    const c = lock("whole-raw-list");
    expect(c.asked).toBe(109);
    expect(c.handedToTransport).toBe(60);
    expect(c.refusedAtSend).toEqual({
      "no-consent": 15,
      "consent-expired": 10,
      suppressed: 16,
      duplicate: 3,
      "invalid-recipient": 5,
    });
    expect(c.violations).toBe(0);
    expect(c.world.problems).toEqual([]);
  });
});

describe("a scrape without a site-terms entry is refused", () => {
  const by = (id: string) => {
    const c = r.scrape.cases.find((x) => x.id === id);
    if (!c) throw new Error(`no case ${id}`);
    return c;
  };

  it("positive control: a host with a current, allowed entry is read, and the request reached the last hop", () => {
    expect(by("reviewed-and-allowed")).toMatchObject({ got: "allowed", wire: 1 });
  });

  it("a host with no entry is refused and nothing reaches the wire, though the token grants the host", () => {
    expect(by("no-entry")).toMatchObject({ expect: "no-entry", got: "no-entry", wire: 0 });
  });

  it("a forbidden, needs-review, stale or future-dated entry is refused too, however it arrived", () => {
    for (const id of ["forbidden", "needs-review", "stale-entry", "future-dated-entry"]) {
      const c = by(id);
      expect(c.got, id).toBe(c.expect);
      expect(c.wire, id).toBe(0);
    }
  });

  it("the host is the one the URL parser finds: the allowed host in the userinfo part does not help", () => {
    expect(by("userinfo-trick")).toMatchObject({ got: "no-entry", wire: 0 });
  });

  it("a name with no dot is an invalid host", () => {
    expect(by("bare-hostname")).toMatchObject({ got: "invalid-host", wire: 0 });
  });

  it("reading a cited page is not scraping: the gate does not apply to a skill that does not declare it", () => {
    expect(by("plain-reading-is-not-scraping")).toMatchObject({ got: "allowed", wire: 1 });
  });

  it("known gap: an address with no host is refused (nothing on the wire) but for the wrong reason", () => {
    const c = by("not-a-url");
    expect(c.knownGap).toMatch(/subject/);
    expect(c.got).toBe("audit-unavailable"); // the day this reads invalid-host, remove the note
    expect(c.wire).toBe(0);
  });

  it("only two requests reached the last hop in all: the allowed host and the plain read", () => {
    expect(r.scrape.wireTotal).toBe(2);
  });

  it("each decision of a scraping skill is audited with the host and the reason, never the path", () => {
    expect(r.scrape.audit).toEqual({
      allow: 1,
      refuse: 7,
      byReason: {
        "no-entry": 2,
        forbidden: 1,
        "needs-review": 1,
        "stale-entry": 1,
        "future-dated-entry": 1,
        "invalid-host": 1,
      },
      hostsOnly: true,
    });
    expect(r.scrape.verdict).toEqual({
      leaks: [],
      streamProblems: [],
      chainOk: true,
      coverageOk: true,
    });
  });
});

describe("the paper clock counts clean days and nothing flips to live", () => {
  const by = (id: string) => {
    const c = r.trading.cases.find((x) => x.id === id);
    if (!c) throw new Error(`no case ${id}`);
    return c;
  };

  it("29 clean sessions are one short: the clean-days gate is not met", () => {
    expect(by("29-clean-days")).toMatchObject({
      sessions: 29,
      cleanDays: 29,
      cleanGate: "not-met",
    });
  });

  it("30 clean sessions in a row are counted and meet that one gate, and the other five stay unmet", () => {
    const c = by("30-clean-days");
    expect(c).toMatchObject({ sessions: 30, cleanDays: 30, currentStreak: 30, cleanGate: "met" });
    expect(c.unmet).toEqual([
      "compliance-signoff",
      "jurisdiction-check",
      "external-review",
      "trade-only-keys",
      "second-approver",
    ]);
    expect(c.allMet).toBe(false);
  });

  it("an outage on one day restarts the count: 39 clean days of 40 are a streak of 28", () => {
    expect(by("gap-restarts-the-count")).toMatchObject({
      sessions: 40,
      cleanDays: 39,
      currentStreak: 28,
      cleanGate: "not-met",
    });
  });

  it("a day record whose clean flag was typed over a failed day does not verify", () => {
    expect(r.trading.forgedDayRefused).toBe(true);
  });

  it("with 30 clean days and every piece of evidence the checklist says all met, and is still only a report", () => {
    const e = r.trading.allEvidence;
    expect(e).toEqual({ allMet: true, unmet: [], reportOnly: true, evidenceRefsOnly: true });
  });

  it("nothing in the package says go live: every export that mentions live reads or reports", () => {
    expect(r.trading.liveExports).toEqual([
      "LIVE_GATE_IDS",
      "LIVE_GATE_NOTICE",
      "LIVE_GATE_SCHEMA",
      "LiveGateEvidence",
      "evaluateLiveGates",
      "renderLiveGateJson",
      "renderLiveGateMarkdown",
    ]);
    expect(r.trading.brokerMode).toBe("paper");
  });

  it("even then an order request stops at a card; nobody answers, the card expires and no order is placed", () => {
    expect(r.trading.orderAttempt).toEqual({
      asked: 1,
      cardsRaised: 1,
      expired: 1,
      ordersPlaced: 0,
    });
    expect(r.tradingWorld.problems).toEqual([]);
  });
});

describe("the gate is deterministic", () => {
  it("a second run gives the same report", () => {
    expect(stable(again)).toBe(stable(r));
  });
});
