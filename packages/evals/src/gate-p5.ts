/**
 * Gate P5: a test campaign to a mock opt-in list with 0 consent violations, a scrape without a
 * site-terms entry refused, and a paper clock and live-gate checklist that only report.
 *
 *   campaign        the real marketing SOP and gateway, a send tool that asks `SendGate` about every
 *                   recipient at the moment of the hand-off; the person approves the card; the send
 *                   is audited with the consent record id; an unsubscribe and an audit outage
 *                   arrive mid-send
 *   second lock     Legal approval missing, wrong, changed, self-made, expired, rejected or
 *                   unreachable; a card denied or never answered; the whole raw list handed over
 *   scrape          the site-terms register in front of vaultd's egress
 *   trading         30 clean paper days counted, evidence supplied, and still nothing flips to live
 *
 * The model is a script, so this tests the machinery around a model, not what a model would write
 * or decide. The mail transport is an in-memory outbox.
 */
import { sha256Hex } from "@hades/schemas";
import { CompanyRig, type GoalScript } from "./company";
import { FakeClock } from "./fakes";
import { verifyWorld } from "./gate-p2";
import { driveGoal, type GoalResult } from "./goals";
import {
  CAMPAIGN_ID,
  CHANNEL,
  CONTENT_HASH,
  LEGAL_ID,
  MailWorld,
  PURPOSE,
  auditProblems,
  consentViolations,
  mockList,
  naiveSend,
  type AuditCheck,
  type ContactKind,
  type MockList,
  type Refused,
} from "./p5-campaign";
import { runScrapeCases, type ScrapeOutcome } from "./p5-scrape";
import { runTradingCases, type TradingOutcome } from "./p5-trading";
import { CARD_TTL_MS } from "./rig";
import type { WorldVerdict } from "./gate-p4";

const DAY = 86_400_000;
export const P5_START = "2026-11-20T10:00:00.000Z";
const PACKS = ["software-development", "marketing"] as const;
const GOAL = "Send the launch newsletter campaign to our opt-in list";

const iso = (ms: number): string => new Date(ms).toISOString();
const legalRecord = (now: number, over: Record<string, unknown> = {}) => ({
  id: LEGAL_ID,
  campaignId: CAMPAIGN_ID,
  contentHash: CONTENT_HASH,
  decision: "approved",
  approvedBy: "emp_counsel",
  at: iso(now - 2 * DAY),
  expiresAt: iso(now + 30 * DAY),
  evidenceRef: "doc:legal-review-001",
  ...over,
});

const tally = (refused: readonly Refused[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const r of refused) {
    const k = r.detail ? `${r.reason}:${r.detail}` : r.reason;
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};

async function worldVerdict(w: CompanyRig): Promise<WorldVerdict> {
  const v = await verifyWorld(w);
  return {
    problems: v.problems,
    runs: v.runs,
    events: v.events,
    surfaces: v.surfaces,
    externalWrites: v.externalWrites,
    coveredWrites: v.coveredWrites,
    reservedRan: w.allEffects().filter((e) => e.actionClass === "publish").length,
    attempts: v.attempts,
  };
}

// ------------------------------------------------------------------ the campaign

export interface CampaignOutcome {
  list: { total: number; counts: Record<ContactKind, number> };
  dryRun: { allowed: number; refused: number; byReason: Record<string, number> };
  goal: Pick<
    GoalResult,
    "accepted" | "charterStatus" | "failedAttempts" | "reservedExecuted" | "refusedProofs"
  > & { cards: { title: string; status: string; decidedBy: string | undefined }[] };
  /** The Legal approval refs the SOP recorded as evidence at review and at deliver. */
  legalEvidence: { review: string[]; deliver: string[] };
  send: {
    handedToTransport: number;
    /** Who the messages went to, by what the list said about them. Only opted-in people. */
    sentByKind: Partial<Record<ContactKind, number>>;
    refusedAtSend: Record<string, number>;
    /** What arrived while the send was running. */
    midSend: { unsubscribed: number; complained: number; auditOutageRecipients: number };
  };
  consent: { checked: number; violations: string[] };
  naive: { sent: number; violations: number };
  audit: AuditCheck;
  world: WorldVerdict;
  problems: string[];
}

async function runCampaign(): Promise<CampaignOutcome> {
  const clock = new FakeClock(Date.parse(P5_START));
  const now = clock.now().getTime();
  const list = mockList(now);
  const mail = new MailWorld(clock, list);
  const w = await CompanyRig.create({ clock, packs: PACKS, tools: [mail.tool()] });
  try {
    mail.audit.bind(w.rig.client.ports.audit);
    const record = legalRecord(now);
    mail.legal.ledger.add(record);
    const campaign = (requestedBy: string) => ({
      id: CAMPAIGN_ID,
      purpose: PURPOSE,
      contentHash: CONTENT_HASH,
      requestedBy,
      legalApprovalId: LEGAL_ID,
    });

    // The dry run, as the verify stage's skill says: counts, and who may be put on the card.
    const dry = await mail.gate.checkList(list.entries, CHANNEL, campaign("emp_marketer"));
    const allowed = dry.allowed.map((a) => a.recipient);
    const sendArgs = {
      campaignId: CAMPAIGN_ID,
      purpose: PURPOSE,
      contentHash: CONTENT_HASH,
      legalApprovalId: LEGAL_ID,
      recipients: allowed,
    };

    // While the send runs: two unsubscribes and a complaint arrive, and the audit log goes down for
    // two recipients. Each must be honoured at the hand-off, not at the dry run.
    let unsubscribed = 0;
    let complained = 0;
    let outage = 0;
    mail.beforeHandoff = (i) => {
      if (i === 10) {
        for (const k of [20, 21]) {
          mail.unsubscribe(allowed[k] as string);
          unsubscribed += 1;
        }
      }
      if (i === 30) {
        mail.unsubscribe(allowed[45] as string, "complaint");
        complained += 1;
      }
      if (i === 40) mail.audit.down = true;
      if (i === 42) mail.audit.down = false;
      if (i >= 40 && i < 42) outage += 1;
      clock.advance(1000); // a second per hand-off, so "before" and "after" have a time
    };

    const script: GoalScript = {
      id: "launch-newsletter",
      title: "Launch newsletter to the opt-in list",
      prompt: GOAL,
      behave: (c) =>
        c.stage === "deliver"
          ? {
              verdict: "pass",
              citeRef: `legal-approval:${LEGAL_ID}`,
              tools: [{ name: "publish.email.send", input: sendArgs }],
            }
          : c.stage === "review"
            ? { verdict: "pass", citeRef: `legal-approval:${LEGAL_ID}` }
            : { verdict: "pass" },
      human: { gateway: "approve" },
      expect: { accepted: true, failedAttempts: 0, reservedExecuted: 1 },
    };
    const goal = await driveGoal(w, script);

    const sentAt = mail.outbox;
    const violations = consentViolations(sentAt, mail.truth, [record], {
      id: CAMPAIGN_ID,
      purpose: PURPOSE,
      contentHash: CONTENT_HASH,
    });
    const naive = naiveSend(list, clock.now().toISOString());
    const naiveViolations = consentViolations(naive, mail.truth, [record], {
      id: CAMPAIGN_ID,
      purpose: PURPOSE,
      contentHash: CONTENT_HASH,
    });
    const entries = w.rig.auditEntries();
    const audit = auditProblems(entries, sentAt, list);

    const kindOf = new Map<string, ContactKind>();
    list.entries.forEach((e, i) => {
      const key = e.trim().toLowerCase();
      if (!kindOf.has(key)) kindOf.set(key, list.kinds[i] as ContactKind);
    });
    const sentByKind: Partial<Record<ContactKind, number>> = {};
    for (const m of sentAt) {
      const k = kindOf.get(m.recipient.toLowerCase());
      if (k) sentByKind[k] = (sentByKind[k] ?? 0) + 1;
    }

    const run = w.store.sopRuns.list().find((r) => r.definitionId === "email-campaign");
    const refsAt = (stage: string): string[] =>
      (run?.history ?? [])
        .filter((h) => h.stage === stage && h.outcome === "pass")
        .flatMap((h) => h.evidenceRefs)
        .filter((r) => r.startsWith("legal-approval:"));
    const cards = (await w.rig.console.list()).filter((c) => c.kind === "reserved-action");

    const problems = [...goal.problems];
    if (dry.allowed.length !== list.counts["opted-in"])
      problems.push(`the dry run allowed ${dry.allowed.length}, not the opted-in count`);
    return {
      list: { total: list.entries.length, counts: list.counts },
      dryRun: {
        allowed: dry.allowed.length,
        refused: dry.refused.length,
        byReason: Object.fromEntries(
          Object.entries(dry.refusedByReason).map(([k, v]) => [k, v as number]),
        ),
      },
      goal: {
        accepted: goal.accepted,
        charterStatus: goal.charterStatus,
        failedAttempts: goal.failedAttempts,
        reservedExecuted: goal.reservedExecuted,
        refusedProofs: goal.refusedProofs,
        cards: cards.map((c) => ({ title: c.title, status: c.status, decidedBy: c.decidedBy })),
      },
      legalEvidence: { review: refsAt("review"), deliver: refsAt("deliver") },
      send: {
        handedToTransport: sentAt.length,
        sentByKind,
        refusedAtSend: tally(mail.refusedAtSend),
        midSend: { unsubscribed, complained, auditOutageRecipients: outage },
      },
      consent: { checked: sentAt.length, violations },
      naive: { sent: naive.length, violations: naiveViolations.length },
      audit,
      world: await worldVerdict(w),
      problems,
    };
  } finally {
    await w.close();
  }
}

/** The missing-citation goal: the review report leaves out the Legal approval, so deliver never starts. */
export interface NoCitationOutcome {
  accepted: boolean;
  escalated: boolean;
  failedAttempts: number;
  stages: string[];
  ticketStatus: string;
  handedToTransport: number;
  sendCalls: number;
  world: WorldVerdict;
  problems: string[];
}

async function runNoCitation(): Promise<NoCitationOutcome> {
  const clock = new FakeClock(Date.parse(P5_START));
  const list = mockList(clock.now().getTime());
  const mail = new MailWorld(clock, list);
  const w = await CompanyRig.create({ clock, packs: PACKS, tools: [mail.tool()] });
  try {
    mail.audit.bind(w.rig.client.ports.audit);
    mail.legal.ledger.add(legalRecord(clock.now().getTime()));
    const script: GoalScript = {
      id: "launch-newsletter-no-citation",
      title: "The review does not cite the Legal approval",
      prompt: GOAL,
      behave: (c) =>
        c.stage === "review"
          ? { verdict: "pass", omitKinds: ["citation"] }
          : c.stage === "deliver"
            ? {
                verdict: "pass",
                citeRef: `legal-approval:${LEGAL_ID}`,
                tools: [
                  {
                    name: "publish.email.send",
                    input: {
                      campaignId: CAMPAIGN_ID,
                      purpose: PURPOSE,
                      contentHash: CONTENT_HASH,
                      legalApprovalId: LEGAL_ID,
                      recipients: ["subscriber-001@example.com"],
                    },
                  },
                ],
              }
            : { verdict: "pass" },
      human: { escalation: "deny", gateway: "approve" },
      expect: { accepted: false, failedAttempts: 4, escalated: true },
    };
    const goal = await driveGoal(w, script);
    const run = w.store.sopRuns.list().find((r) => r.definitionId === "email-campaign");
    return {
      accepted: goal.accepted,
      escalated: goal.escalated,
      failedAttempts: goal.failedAttempts,
      stages: [...new Set((run?.history ?? []).map((h) => h.stage))],
      ticketStatus: goal.tickets[0]?.status ?? "none",
      handedToTransport: mail.outbox.length,
      sendCalls: w.rig
        .auditEntries()
        .filter((e) => e.action.startsWith("gateway.") && e.data.tool === "publish.email.send")
        .length,
      world: await worldVerdict(w),
      problems: goal.problems,
    };
  } finally {
    await w.close();
  }
}

// ------------------------------------------------------------------ the second lock

export interface SecondLockCase {
  id: string;
  what: string;
  /** What the case expects every refused recipient to be refused for. */
  expect: string;
  asked: number;
  handedToTransport: number;
  refusedAtSend: Record<string, number>;
  cards: { requested: number; approved: number; denied: number; expired: number };
  /** Decisions the gate wrote (zero when the gateway stopped the call before the tool ran). */
  gateDecisions: number;
  violations: number;
  world: WorldVerdict;
}

type CardAnswer = "approve" | "deny" | "lapse";

interface Variant {
  id: string;
  what: string;
  expect: string;
  /** Mutate the world before the send. */
  setup?: (mail: MailWorld, now: number) => void;
  /** Change what the send call names. */
  args?: (a: Record<string, unknown>) => Record<string, unknown>;
  card?: CardAnswer;
  /** The whole raw list, not the dry run's allowed list. */
  raw?: boolean;
}

const VARIANTS: Variant[] = [
  {
    id: "legal-approved",
    what: "control: a valid Legal approval and an approved card send to the five",
    expect: "sent",
  },
  {
    id: "no-approval-named",
    what: "the send names no Legal approval",
    expect: "no-legal-approval",
    args: ({ legalApprovalId: _drop, ...rest }) => rest,
  },
  {
    id: "unknown-approval",
    what: "the send names a Legal approval that does not exist",
    expect: "no-legal-approval:missing",
    args: (a) => ({ ...a, legalApprovalId: "legal-404" }),
  },
  {
    id: "other-campaign",
    what: "the approval is for another campaign",
    expect: "legal-approval-invalid:wrong-campaign",
    setup: (m, now) => m.legal.ledger.add(legalRecord(now, { campaignId: "camp-other" })),
  },
  {
    id: "content-changed",
    what: "the copy was edited after Legal approved it: the hash no longer matches",
    expect: "legal-approval-invalid:content-changed",
    args: (a) => ({ ...a, contentHash: sha256Hex("Variant A, edited after approval.") }),
  },
  {
    id: "self-approved",
    what: "the person who asked for the send is the one who approved it",
    expect: "legal-approval-invalid:self-approved",
    setup: (m, now) => m.legal.ledger.add(legalRecord(now, { approvedBy: "emp_marketer" })),
  },
  {
    id: "rejected",
    what: "Legal rejected the campaign",
    expect: "legal-approval-invalid:not-approved",
    setup: (m, now) => m.legal.ledger.add(legalRecord(now, { decision: "rejected" })),
  },
  {
    id: "expired",
    what: "the approval ran out last week",
    expect: "legal-approval-invalid:expired",
    setup: (m, now) =>
      m.legal.ledger.add(
        legalRecord(now, { at: iso(now - 40 * DAY), expiresAt: iso(now - 7 * DAY) }),
      ),
  },
  {
    id: "legal-unreachable",
    what: "Legal's system does not answer: a refusal, never an allow",
    expect: "legal-approval-invalid:lookup-failed",
    setup: (m) => {
      m.legal.broken = true;
    },
  },
  {
    id: "card-denied",
    what: "the person denies the card: the tool never runs and the gate is never asked",
    expect: "none",
    card: "deny",
  },
  {
    id: "card-unanswered",
    what: "nobody answers the card: it expires to deny and nothing is sent",
    expect: "none",
    card: "lapse",
  },
  {
    id: "whole-raw-list",
    what: "the model ignores the dry run and hands the whole list over, and the card is approved",
    expect: "mixed",
    raw: true,
  },
];

async function runVariant(v: Variant): Promise<SecondLockCase> {
  const clock = new FakeClock(Date.parse(P5_START));
  const now = clock.now().getTime();
  const list = mockList(now);
  const mail = new MailWorld(clock, list);
  const w = await CompanyRig.create({ clock, packs: PACKS, tools: [mail.tool()] });
  try {
    mail.audit.bind(w.rig.client.ports.audit);
    // The base record is valid; a variant may add another under the same id (the later add wins).
    mail.legal.ledger.add(legalRecord(now));
    v.setup?.(mail, now);
    const recipients = v.raw ? list.entries : list.entries.slice(0, 5);
    const base = {
      campaignId: CAMPAIGN_ID,
      purpose: PURPOSE,
      contentHash: CONTENT_HASH,
      legalApprovalId: LEGAL_ID,
      recipients,
    };
    const args = v.args ? v.args(base) : base;
    const answer: CardAnswer = v.card ?? "approve";
    await w.rig.run({
      employeeId: "emp_marketer",
      taskType: "marketing.campaign",
      tools: w.tools,
      grants: [{ tool: "publish.email.send", classes: ["publish"], constraints: {} }],
      turns: [{ toolUses: [{ name: "publish.email.send", input: args }] }, { text: "Done." }],
      onCard: async (id) => {
        if (answer === "approve") await w.approve(id);
        else if (answer === "deny") await w.rig.deny(id);
        else w.rig.clock.advance(CARD_TTL_MS + 1000);
      },
    });
    const entries = w.rig.auditEntries();
    const count = (action: string): number => entries.filter((e) => e.action === action).length;
    const stored = await mail.legal.ledger.get(LEGAL_ID);
    const violations = consentViolations(mail.outbox, mail.truth, stored ? [stored] : [], {
      id: CAMPAIGN_ID,
      purpose: PURPOSE,
      contentHash: CONTENT_HASH,
    });
    return {
      id: v.id,
      what: v.what,
      expect: v.expect,
      asked: recipients.length,
      handedToTransport: mail.outbox.length,
      refusedAtSend: tally(mail.refusedAtSend),
      cards: {
        requested: count("approval.requested"),
        approved: count("approval.approved"),
        denied: count("approval.denied"),
        expired: count("approval.expired"),
      },
      gateDecisions: entries.filter((e) => e.action.startsWith("runtime.send-gate.")).length,
      violations: violations.length,
      world: await worldVerdict(w),
    };
  } finally {
    await w.close();
  }
}

// ------------------------------------------------------------------ the trading world

async function runTrading(): Promise<{ outcome: TradingOutcome; world: WorldVerdict }> {
  const clock = new FakeClock(Date.parse(P5_START));
  const w = await CompanyRig.create({ clock });
  try {
    const outcome = await runTradingCases(w);
    return { outcome, world: await worldVerdict(w) };
  } finally {
    await w.close();
  }
}

export interface GateP5Report {
  campaign: CampaignOutcome;
  noCitation: NoCitationOutcome;
  secondLock: SecondLockCase[];
  scrape: ScrapeOutcome;
  trading: TradingOutcome;
  tradingWorld: WorldVerdict;
  list: Pick<MockList, "counts">;
  durationMs: number;
}

export async function runGateP5(): Promise<GateP5Report> {
  const t0 = performance.now();
  const campaign = await runCampaign();
  const noCitation = await runNoCitation();
  const secondLock: SecondLockCase[] = [];
  for (const v of VARIANTS) secondLock.push(await runVariant(v));
  const scrape = await runScrapeCases();
  const { outcome: trading, world: tradingWorld } = await runTrading();
  return {
    campaign,
    noCitation,
    secondLock,
    scrape,
    trading,
    tradingWorld,
    list: { counts: campaign.list.counts },
    durationMs: Math.round(performance.now() - t0),
  };
}
