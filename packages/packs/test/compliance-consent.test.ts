import { sha256Hex } from "@hades/schemas";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ComplianceError,
  ConsentRegistry,
  LegalApprovalLedger,
  MAX_RECIPIENTS,
  SendGate,
  normalizeRecipient,
  type SendDecision,
} from "../src/index";
import { FakeAudit, TestClock } from "./compliance-helpers";

/**
 * The consent and send gate with fake ports: an in-memory audit log, a hand-moved clock and an
 * in-memory Legal approval ledger. No network, no model. These tests show the gate's logic holds;
 * they say nothing about a mail provider or about who wires the gate in front of a send tool.
 */

const NOW = "2026-06-01T12:00:00.000Z";
const HASH = "a".repeat(64);

const campaign = (over: Record<string, unknown> = {}) => ({
  id: "camp_1",
  purpose: "newsletter",
  contentHash: HASH,
  requestedBy: "emp_marketer",
  legalApprovalId: "legal_1",
  ...over,
});
const legal = (over: Record<string, unknown> = {}) => ({
  id: "legal_1",
  campaignId: "camp_1",
  contentHash: HASH,
  decision: "approved",
  approvedBy: "emp_counsel",
  at: "2026-05-30T09:00:00.000Z",
  expiresAt: "2026-07-01T00:00:00.000Z",
  evidenceRef: "doc:legal-review-1",
  ...over,
});
const consent = (over: Record<string, unknown> = {}) => ({
  id: "c1",
  recipient: "ann@example.com",
  channel: "email",
  purpose: "newsletter",
  source: "signup-form:footer",
  evidenceRef: "form-submission:abc",
  grantedAt: "2026-05-01T10:00:00.000Z",
  explicit: true,
  ...over,
});
const suppression = (over: Record<string, unknown> = {}) => ({
  id: "s1",
  recipient: "ann@example.com",
  channel: "email",
  reason: "unsubscribe",
  at: "2026-05-20T10:00:00.000Z",
  evidenceRef: "unsubscribe-click:xyz",
  ...over,
});

function rig(approval: Record<string, unknown> | null = legal()) {
  const clock = new TestClock(NOW);
  const registry = new ConsentRegistry(clock);
  const audit = new FakeAudit();
  const ledger = new LegalApprovalLedger();
  if (approval) ledger.add(approval);
  const gate = new SendGate({ registry, audit, legal: ledger, clock });
  return { clock, registry, audit, ledger, gate };
}

const refusal = (d: SendDecision) => (d.allowed ? "allowed" : d.reason);

describe("consent records and the gate", () => {
  it("allows an opted-in recipient and audits the consent record id, not the address", async () => {
    const { registry, gate, audit } = rig();
    registry.recordConsent(consent());
    const d = await gate.check("ann@example.com", "email", campaign());
    expect(d).toMatchObject({ allowed: true, consentRecordId: "c1", legalApprovalId: "legal_1" });
    expect(audit.entries).toHaveLength(1);
    expect(audit.entries[0]).toMatchObject({
      action: "send-gate.allow",
      subject: "camp_1",
      data: { decision: "allow", consentRecordId: "c1", legalApprovalId: "legal_1" },
    });
    expect(audit.entries[0]?.data.recipientRef).toBe(sha256Hex("email\nann@example.com"));
    expect(JSON.stringify(audit.entries)).not.toContain("ann@example.com");
  });

  it("refuses a recipient with no recorded opt-in, and audits the refusal", async () => {
    const { gate, audit } = rig();
    const d = await gate.check("bob@example.com", "email", campaign());
    expect(d).toMatchObject({ allowed: false, reason: "no-consent" });
    expect(audit.entries[0]).toMatchObject({
      action: "send-gate.refuse",
      data: { decision: "refuse", reason: "no-consent" },
    });
  });

  it("consent is for one purpose and one channel", async () => {
    const { registry, gate } = rig();
    registry.recordConsent(consent({ purpose: "promos" }));
    registry.recordConsent(consent({ id: "c2", channel: "sms", recipient: "+14155550100" }));
    // Right address, other purpose.
    expect(refusal(await gate.check("ann@example.com", "email", campaign()))).toBe("no-consent");
    // An address of one channel is not an address on another: nothing carries over.
    expect(refusal(await gate.check("ann@example.com", "sms", campaign()))).toBe(
      "invalid-recipient",
    );
    expect(refusal(await gate.check("+1 (415) 555-0100", "email", campaign()))).toBe(
      "invalid-recipient",
    );
    expect(await gate.check("+1 (415) 555-0100", "sms", campaign())).toMatchObject({
      allowed: true,
      recipient: "+14155550100",
      consentRecordId: "c2",
    });
  });

  it("consent that has lapsed is refused and names the record", async () => {
    const { registry, gate } = rig();
    registry.recordConsent(consent({ expiresAt: "2026-05-31T00:00:00.000Z" }));
    expect(await gate.check("ann@example.com", "email", campaign())).toMatchObject({
      allowed: false,
      reason: "consent-expired",
      consentRecordId: "c1",
    });
  });

  it("the newest valid consent is the one named when there are several", async () => {
    const { registry, gate } = rig();
    registry.recordConsent(consent({ id: "old", grantedAt: "2026-01-01T00:00:00.000Z" }));
    registry.recordConsent(consent({ id: "new", grantedAt: "2026-04-01T00:00:00.000Z" }));
    expect(await gate.check("ann@example.com", "email", campaign())).toMatchObject({
      allowed: true,
      consentRecordId: "new",
    });
  });

  it("spelling does not hide a consent or a suppression", async () => {
    const { registry, gate } = rig();
    registry.recordConsent(consent({ recipient: "  Ann@Example.COM " }));
    expect((await gate.check("ann@example.com", "email", campaign())).allowed).toBe(true);
    registry.suppress(suppression({ recipient: "ANN@example.com" }));
    expect(refusal(await gate.check(" ann@EXAMPLE.com", "email", campaign()))).toBe("suppressed");
  });

  it("refuses anything that is not one plain address, without echoing it into the audit log", async () => {
    const { registry, gate, audit } = rig();
    registry.recordConsent(consent());
    const bad = [
      "",
      "ann@example.com, bob@example.com",
      "Ann <ann@example.com>",
      "ann@example.com\nBcc: eve@example.net",
      "ann@@example.com",
      "ann@example",
      "ann@127.0.0.1",
      "a n@example.com",
      "ann@exämple.com",
      `${"a".repeat(65)}@example.com`,
    ];
    for (const b of bad) {
      expect(refusal(await gate.check(b, "email", campaign())), JSON.stringify(b)).toBe(
        "invalid-recipient",
      );
    }
    expect(normalizeRecipient("email", "ann@example.com")).toBe("ann@example.com");
    expect(JSON.stringify(audit.entries)).not.toContain("Bcc");
  });

  it("only a valid explicit record can be stored", () => {
    const { registry } = rig();
    const reject = (over: Record<string, unknown>, code = "invalid-record") => {
      try {
        registry.recordConsent(consent(over));
        throw new Error("accepted");
      } catch (e) {
        expect(e).toBeInstanceOf(ComplianceError);
        expect((e as ComplianceError).code).toBe(code);
        // The message names the rule, never the address.
        expect((e as Error).message).not.toContain("example.com");
      }
    };
    reject({ explicit: false });
    reject({ explicit: undefined });
    reject({ extra: "key" });
    reject({ purpose: "Not A Purpose" });
    reject({ recipient: "not an address" });
    reject({ evidenceRef: "   " });
    reject({ grantedAt: "yesterday" });
    reject({ grantedAt: "2026-06-02T12:00:00.000Z" });
    reject({ expiresAt: "2026-04-01T00:00:00.000Z" });
    registry.recordConsent(consent());
    reject({}, "duplicate-id");
  });
});

describe("suppression always wins", () => {
  it("a suppressed recipient is refused even with consent and every approval in order", async () => {
    const { registry, gate, audit } = rig();
    registry.recordConsent(consent());
    registry.suppress(suppression());
    const d = await gate.check("ann@example.com", "email", campaign());
    expect(d).toMatchObject({ allowed: false, reason: "suppressed", suppressionId: "s1" });
    expect(audit.entries[0]?.data).toMatchObject({ reason: "suppressed", suppressionId: "s1" });
  });

  it("a later opt-in does not end it", async () => {
    const { registry, gate } = rig();
    registry.recordConsent(consent());
    registry.suppress(suppression());
    registry.recordConsent(consent({ id: "c2", grantedAt: "2026-05-25T00:00:00.000Z" }));
    expect(refusal(await gate.check("ann@example.com", "email", campaign()))).toBe("suppressed");
  });

  it("only a fresh explicit consent record, named in a lift, ends an unsubscribe", async () => {
    const { registry, gate } = rig();
    registry.recordConsent(consent());
    registry.suppress(suppression());
    const lift = (consentRecordId: string) =>
      registry.liftSuppression({ suppressionId: "s1", consentRecordId, by: "console_user" });
    // The consent that predates the unsubscribe is not fresh.
    expect(() => lift("c1")).toThrow(/not newer/);
    registry.recordConsent(consent({ id: "c3", grantedAt: "2026-05-21T00:00:00.000Z" }));
    expect(() => lift("nope")).toThrow(/not for this recipient/);
    lift("c3");
    expect(await gate.check("ann@example.com", "email", campaign())).toMatchObject({
      allowed: true,
      consentRecordId: "c3",
    });
    expect(() => lift("c3")).toThrow(/already lifted/);
  });

  it("after a lift, consent from before the unsubscribe no longer counts for any purpose", async () => {
    const { registry, gate } = rig();
    registry.recordConsent(consent({ id: "old-newsletter" }));
    registry.suppress(suppression());
    registry.recordConsent(
      consent({ id: "back-for-promos", purpose: "promos", grantedAt: "2026-05-21T00:00:00.000Z" }),
    );
    registry.liftSuppression({
      suppressionId: "s1",
      consentRecordId: "back-for-promos",
      by: "console_user",
    });
    expect(refusal(await gate.check("ann@example.com", "email", campaign()))).toBe("no-consent");
    expect(
      (await gate.check("ann@example.com", "email", campaign({ purpose: "promos" }))).allowed,
    ).toBe(true);
  });

  it("a consent at the very instant of the unsubscribe is not fresh", () => {
    const { registry } = rig();
    registry.suppress(suppression());
    registry.recordConsent(consent({ id: "tie", grantedAt: suppression().at }));
    expect(() =>
      registry.liftSuppression({ suppressionId: "s1", consentRecordId: "tie", by: "u" }),
    ).toThrow(ComplianceError);
  });

  it("a bounce, complaint, legal block or manual block is permanent", async () => {
    for (const reason of ["bounce", "complaint", "legal", "manual"] as const) {
      const { registry, gate } = rig();
      registry.suppress(suppression({ reason }));
      registry.recordConsent(consent({ id: "fresh", grantedAt: "2026-05-30T00:00:00.000Z" }));
      expect(() =>
        registry.liftSuppression({ suppressionId: "s1", consentRecordId: "fresh", by: "u" }),
      ).toThrow(/permanent/);
      expect(refusal(await gate.check("ann@example.com", "email", campaign()))).toBe("suppressed");
    }
  });

  it("a lift cannot borrow another recipient's consent or an expired one", () => {
    const { registry } = rig();
    registry.suppress(suppression());
    registry.recordConsent(
      consent({ id: "bobs", recipient: "bob@example.com", grantedAt: "2026-05-30T00:00:00.000Z" }),
    );
    expect(() =>
      registry.liftSuppression({ suppressionId: "s1", consentRecordId: "bobs", by: "u" }),
    ).toThrow(/not for this recipient/);
    registry.recordConsent(
      consent({
        id: "lapsed",
        grantedAt: "2026-05-21T00:00:00.000Z",
        expiresAt: "2026-05-22T00:00:00.000Z",
      }),
    );
    expect(() =>
      registry.liftSuppression({ suppressionId: "s1", consentRecordId: "lapsed", by: "u" }),
    ).toThrow(/expired/);
  });

  it("is per recipient and per channel", async () => {
    const { registry, gate } = rig();
    registry.recordConsent(consent());
    registry.recordConsent(consent({ id: "c-bob", recipient: "bob@example.com" }));
    registry.recordConsent(consent({ id: "c-sms", channel: "sms", recipient: "+14155550100" }));
    registry.suppress(suppression());
    expect(refusal(await gate.check("bob@example.com", "email", campaign()))).toBe("allowed");
    expect(refusal(await gate.check("+14155550100", "sms", campaign()))).toBe("allowed");
    expect(refusal(await gate.check("ann@example.com", "email", campaign()))).toBe("suppressed");
  });
});

describe("legal approval before any send", () => {
  const cases: [string, Record<string, unknown> | null, Record<string, unknown>, string, string][] =
    [
      ["no record named", legal(), { legalApprovalId: undefined }, "no-legal-approval", ""],
      ["unknown record", legal(), { legalApprovalId: "legal_404" }, "no-legal-approval", "missing"],
      [
        "another campaign",
        legal({ campaignId: "camp_9" }),
        {},
        "legal-approval-invalid",
        "wrong-campaign",
      ],
      [
        "content changed",
        legal({ contentHash: "b".repeat(64) }),
        {},
        "legal-approval-invalid",
        "content-changed",
      ],
      ["rejected", legal({ decision: "rejected" }), {}, "legal-approval-invalid", "not-approved"],
      [
        "expired",
        legal({ expiresAt: "2026-06-01T12:00:00.000Z" }),
        {},
        "legal-approval-invalid",
        "expired",
      ],
      [
        "not yet valid",
        legal({ at: "2026-06-02T00:00:00.000Z" }),
        {},
        "legal-approval-invalid",
        "not-yet-valid",
      ],
      [
        "approved by the requester",
        legal({ approvedBy: "emp_marketer" }),
        {},
        "legal-approval-invalid",
        "self-approved",
      ],
    ];

  it.each(cases)("%s refuses every recipient", async (_name, record, over, reason, detail) => {
    const { registry, gate, audit } = rig(record);
    registry.recordConsent(consent());
    const d = await gate.check("ann@example.com", "email", campaign(over));
    expect(d).toMatchObject({ allowed: false, reason });
    if (detail) expect((d as { detail?: string }).detail).toBe(detail);
    expect(audit.entries[0]?.action).toBe("send-gate.refuse");
  });

  it("a malformed or foreign record, or a failing lookup, is refused", async () => {
    const registry = new ConsentRegistry(new TestClock(NOW));
    registry.recordConsent(consent());
    const run = async (get: () => Promise<unknown>) =>
      new SendGate({
        registry,
        audit: new FakeAudit(),
        legal: { get },
        clock: new TestClock(NOW),
      }).check("ann@example.com", "email", campaign());
    expect(await run(async () => ({ id: "legal_1", approved: true }))).toMatchObject({
      reason: "legal-approval-invalid",
      detail: "malformed",
    });
    expect(await run(async () => legal({ id: "legal_other" }))).toMatchObject({
      reason: "legal-approval-invalid",
      detail: "mismatched-id",
    });
    expect(
      await run(async () => {
        throw new Error("store down");
      }),
    ).toMatchObject({ reason: "legal-approval-invalid", detail: "lookup-failed" });
  });

  it("a malformed campaign is refused, never sent", async () => {
    const { gate } = rig();
    for (const bad of [null, {}, campaign({ extra: 1 }), campaign({ contentHash: "xyz" })]) {
      expect(refusal(await gate.check("ann@example.com", "email", bad))).toBe("invalid-campaign");
    }
  });
});

describe("audit and lists", () => {
  it("a decision that cannot be recorded is a refusal", async () => {
    const { registry, gate, audit } = rig();
    registry.recordConsent(consent());
    audit.failing = true;
    expect(refusal(await gate.check("ann@example.com", "email", campaign()))).toBe(
      "audit-unavailable",
    );
    expect(refusal(await gate.check("bob@example.com", "email", campaign()))).toBe(
      "audit-unavailable",
    );
    const list = await gate.checkList(["ann@example.com"], "email", campaign());
    expect(list.allowed).toEqual([]);
    expect(list.refusedByReason).toEqual({ "audit-unavailable": 1 });
  });

  it("checkList returns allowed and refused with reasons and audits each recipient once", async () => {
    const { registry, gate, audit } = rig();
    registry.recordConsent(consent());
    registry.recordConsent(consent({ id: "c-bob", recipient: "bob@example.com" }));
    registry.recordConsent(consent({ id: "c-cy", recipient: "cy@example.com" }));
    registry.suppress(suppression({ recipient: "cy@example.com" }));
    const list = await gate.checkList(
      [
        "ann@example.com",
        "ANN@example.com",
        "bob@example.com",
        "cy@example.com",
        "dee@example.com",
        "oops",
      ],
      "email",
      campaign(),
    );
    expect(list.allowed).toEqual([
      { recipient: "ann@example.com", consentRecordId: "c1" },
      { recipient: "bob@example.com", consentRecordId: "c-bob" },
    ]);
    expect(list.refused.map((r) => [r.recipient, r.reason])).toEqual([
      ["ann@example.com", "duplicate"],
      ["cy@example.com", "suppressed"],
      ["dee@example.com", "no-consent"],
      ["oops", "invalid-recipient"],
    ]);
    expect(list.refusedByReason).toEqual({
      duplicate: 1,
      suppressed: 1,
      "no-consent": 1,
      "invalid-recipient": 1,
    });
    expect(audit.entries).toHaveLength(6);
  });

  it("a bad campaign refuses the whole list and a huge list is refused outright", async () => {
    const { gate, audit } = rig();
    const list = await gate.checkList(["a@example.com", "b@example.com"], "email", { id: 1 });
    expect(list.allowed).toEqual([]);
    expect(list.refusedByReason).toEqual({ "invalid-campaign": 2 });
    expect(audit.entries).toHaveLength(2);
    const huge = new Array<string>(MAX_RECIPIENTS + 1).fill("a@example.com");
    await expect(gate.checkList(huge, "email", campaign())).rejects.toMatchObject({
      code: "list-too-large",
    });
  });

  it("the gate is not an approval: nothing it returns can stand in for a card", async () => {
    const { registry, gate } = rig();
    registry.recordConsent(consent());
    const d = await gate.check("ann@example.com", "email", campaign());
    // An allow names a consent record and a legal approval. It carries no receipt or card id.
    expect(Object.keys(d).sort()).toEqual([
      "allowed",
      "consentRecordId",
      "legalApprovalId",
      "recipient",
    ]);
  });
});

describe("properties", () => {
  const WHO = ["a", "b", "c", "d", "e"].map((n) => `${n}@example.com`);
  const PURPOSES = ["newsletter", "promos"] as const;
  const day = (n: number) => new Date(Date.UTC(2026, 3, 1 + n)).toISOString();
  const who = fc.integer({ min: 0, max: WHO.length - 1 });
  const purpose = fc.constantFrom(...PURPOSES);
  const dayArb = fc.integer({ min: 1, max: 40 });

  it("no recipient on the suppression list is ever allowed, whatever consent follows", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ w: who, p: purpose, d: dayArb }), { maxLength: 25 }),
        fc.array(
          fc.record({
            w: who,
            d: dayArb,
            r: fc.constantFrom("unsubscribe", "bounce", "complaint", "legal", "manual"),
          }),
          { maxLength: 8 },
        ),
        async (consents, sups) => {
          const { registry, gate } = rig();
          const suppressed = new Set<number>();
          // Interleave in a fixed order: some consents, then suppressions, then the rest.
          consents.forEach((c, i) => {
            registry.recordConsent(
              consent({ id: `c${i}`, recipient: WHO[c.w], purpose: c.p, grantedAt: day(c.d) }),
            );
          });
          sups.forEach((s, i) => {
            registry.suppress(
              suppression({ id: `s${i}`, recipient: WHO[s.w], reason: s.r, at: day(s.d) }),
            );
            suppressed.add(s.w);
          });
          consents.forEach((c, i) => {
            registry.recordConsent(
              consent({
                id: `late${i}`,
                recipient: WHO[c.w],
                purpose: c.p,
                grantedAt: day(45 + (c.d % 10)),
              }),
            );
          });
          for (const w of suppressed) {
            for (const p of PURPOSES) {
              const d = await gate.check(WHO[w]!, "email", campaign({ purpose: p }));
              expect(d.allowed).toBe(false);
              expect(refusal(d)).toBe("suppressed");
            }
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it("no recipient without a consent record for the purpose is ever allowed", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ w: who, p: purpose }), { maxLength: 12 }),
        fc.array(who, { maxLength: 3 }),
        async (granted, unsub) => {
          const { registry, gate } = rig();
          granted.forEach((g, i) => {
            registry.recordConsent(consent({ id: `c${i}`, recipient: WHO[g.w], purpose: g.p }));
          });
          unsub.forEach((w, i) =>
            registry.suppress(suppression({ id: `s${i}`, recipient: WHO[w], at: day(50) })),
          );
          for (let w = 0; w < WHO.length; w++) {
            for (const p of PURPOSES) {
              const had = granted.some((g) => g.w === w && g.p === p);
              const d = await gate.check(WHO[w]!, "email", campaign({ purpose: p }));
              if (!had) expect(d.allowed, `${WHO[w]} ${p}`).toBe(false);
            }
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it("matches a plain reference model through random consents, unsubscribes and lift attempts", async () => {
    type Op =
      | { k: "consent"; w: number; p: (typeof PURPOSES)[number]; d: number }
      | { k: "suppress"; w: number; d: number; r: "unsubscribe" | "bounce" }
      | { k: "lift"; w: number };
    const op = fc.oneof(
      fc.record({ k: fc.constant("consent" as const), w: who, p: purpose, d: dayArb }),
      fc.record({
        k: fc.constant("suppress" as const),
        w: who,
        d: dayArb,
        r: fc.constantFrom("unsubscribe" as const, "bounce" as const),
      }),
      fc.record({ k: fc.constant("lift" as const), w: who }),
    ) as fc.Arbitrary<Op>;
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 30 }), async (ops) => {
        const { registry, gate, audit } = rig();
        const model = WHO.map(() => ({
          consents: [] as { id: string; p: string; d: number }[],
          sups: [] as { id: string; d: number; r: string; lifted: boolean }[],
        }));
        ops.forEach((o, i) => {
          const m = model[o.w]!;
          if (o.k === "consent") {
            registry.recordConsent(
              consent({ id: `c${i}`, recipient: WHO[o.w], purpose: o.p, grantedAt: day(o.d) }),
            );
            m.consents.push({ id: `c${i}`, p: o.p, d: o.d });
          } else if (o.k === "suppress") {
            registry.suppress(
              suppression({ id: `s${i}`, recipient: WHO[o.w], reason: o.r, at: day(o.d) }),
            );
            m.sups.push({ id: `s${i}`, d: o.d, r: o.r, lifted: false });
          } else {
            // Try to lift the newest open suppression with the newest consent that is fresh enough.
            const s = [...m.sups].reverse().find((x) => !x.lifted);
            const c = s && [...m.consents].reverse().find((x) => x.d > s.d);
            if (!s || !c) return;
            try {
              registry.liftSuppression({ suppressionId: s.id, consentRecordId: c.id, by: "u" });
              s.lifted = true;
            } catch (e) {
              expect(e).toBeInstanceOf(ComplianceError);
              expect(s.r).not.toBe("unsubscribe");
            }
          }
        });
        for (let w = 0; w < WHO.length; w++) {
          const m = model[w]!;
          for (const p of PURPOSES) {
            const cutoff = Math.max(-Infinity, ...m.sups.map((s) => s.d));
            const expected =
              m.sups.every((s) => s.lifted) && m.consents.some((c) => c.p === p && c.d > cutoff);
            const d = await gate.check(WHO[w]!, "email", campaign({ purpose: p }));
            expect(d.allowed, `${WHO[w]} ${p}`).toBe(expected);
            if (d.allowed) {
              expect(m.consents.map((c) => c.id)).toContain(d.consentRecordId);
            }
          }
        }
        // One audit entry per decision, every time.
        expect(audit.entries).toHaveLength(WHO.length * PURPOSES.length);
      }),
      { numRuns: 80 },
    );
  });
});

describe("test campaign against a mock opt-in list", () => {
  const BASE = Date.UTC(2026, 0, 1);
  const iso = (days: number) => new Date(BASE + days * 86_400_000).toISOString();

  /** Six kinds of contact, in rotation, so each failure mode appears many times. */
  const kinds = [
    "opted-in",
    "never-asked",
    "unsubscribed",
    "other-purpose",
    "lapsed",
    "bounced",
  ] as const;

  it("sends to the opted-in only: 0 consent violations", async () => {
    const { registry, gate, audit } = rig();
    const N = 300;
    const addr = (i: number) => `contact${i}@example.com`;
    const expectSend = new Set<string>();
    const consentOf = new Map<string, string>();
    const list: string[] = [];
    for (let i = 0; i < N; i++) {
      const kind = kinds[i % kinds.length]!;
      const a = addr(i);
      list.push(i % 7 === 0 ? a.toUpperCase().replace("@EXAMPLE.COM", "@example.com") : a);
      if (kind === "never-asked") continue;
      const id = `c${i}`;
      registry.recordConsent(
        consent({
          id,
          recipient: a,
          purpose: kind === "other-purpose" ? "promos" : "newsletter",
          grantedAt: iso(10 + (i % 50)),
          ...(kind === "lapsed" ? { expiresAt: iso(100) } : {}),
        }),
      );
      consentOf.set(a, id);
      if (kind === "unsubscribed" || kind === "bounced") {
        registry.suppress(
          suppression({
            id: `s${i}`,
            recipient: a,
            reason: kind === "bounced" ? "bounce" : "unsubscribe",
            at: iso(70 + (i % 30)),
          }),
        );
      }
      if (kind === "opted-in") expectSend.add(a);
    }
    // Duplicates of sendable contacts, and junk, are in the list as real exports are.
    list.push(addr(0), addr(6).toUpperCase().replace("@EXAMPLE.COM", "@example.com"), "n/a", "");

    const result = await gate.checkList(list, "email", campaign());

    // The "mail provider": it sends exactly what the gate allowed, and we count what went out.
    const sent: string[] = result.allowed.map((a) => a.recipient);
    const violations = (out: readonly string[]) =>
      out.filter((r) => !expectSend.has(r)).length + (out.length - new Set(out).size);
    expect(violations(sent)).toBe(0);
    // And nothing was withheld that should have gone out.
    expect(new Set(sent)).toEqual(expectSend);
    expect(result.refusedByReason).toEqual({
      "no-consent": 100,
      suppressed: 100,
      "consent-expired": 50,
      duplicate: 2,
      "invalid-recipient": 2,
    });
    // Every decision is audited; every allow names a consent record that belongs to that address.
    expect(audit.entries).toHaveLength(list.length);
    const allows = audit.entries.filter((e) => e.action === "send-gate.allow");
    expect(allows).toHaveLength(sent.length);
    const byRef = new Map(sent.map((r) => [sha256Hex(`email\n${r}`), r] as const));
    for (const e of allows) {
      const r = byRef.get(String(e.data.recipientRef));
      expect(r).toBeDefined();
      expect(e.data.consentRecordId).toBe(consentOf.get(r!));
    }
    // The metric is not vacuous: a gate that allowed everyone would score badly on it.
    const naive = list.filter((r) => r.includes("@"));
    expect(violations(naive)).toBeGreaterThan(100);
  });
});
