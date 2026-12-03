import { Id, IsoTimestamp, Sha256Hex, sha256Hex, type AuditPort } from "@hades/schemas";
import { z } from "zod";
import { CLOCK_SKEW_MS, ComplianceError, firstIssue, systemClock, type Clock } from "./common";
import { verifyLegalApproval, type LegalApprovalPort } from "./legal-approval";

/**
 * Consent records, suppression and the gate that sits in front of every marketing send.
 *
 * What this is: a deterministic check that a recipient has a recorded, explicit opt-in for this
 * channel and purpose, is not suppressed, and that the campaign has a Legal approval for exactly
 * the content being sent. Every decision, allowed or refused, is written to the audit log.
 *
 * What this is not: an approval. Sending is action class `publish`, which always needs a
 * human-approved card and a single-use receipt at the gateway (security invariant 4). Passing this
 * gate never replaces the card; failing it means the send tool must not even ask for one.
 */

export const CONSENT_CHANNELS = ["email", "sms", "social-dm"] as const;
export const ConsentChannel = z.enum(CONSENT_CHANNELS);
export type ConsentChannel = z.infer<typeof ConsentChannel>;

/** What the person agreed to receive ("newsletter", "product-updates"). Consent is per purpose. */
const Purpose = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
const Evidence = z.string().trim().min(1).max(500);
const Recipient = z.string().min(1).max(320);

/**
 * An explicit opt-in: the person's own affirmative act, with a pointer to the proof (a form
 * submission id, a double-opt-in confirmation id), never the proof itself. There is no record for
 * "inferred" or "assumed" consent, so none can be stored.
 */
export const ConsentRecord = z.strictObject({
  id: Id,
  recipient: Recipient,
  channel: ConsentChannel,
  purpose: Purpose,
  /** Where it was captured, for example "signup-form:footer". */
  source: z.string().trim().min(1).max(200),
  evidenceRef: Evidence,
  grantedAt: IsoTimestamp,
  expiresAt: IsoTimestamp.optional(),
  explicit: z.literal(true),
});
export type ConsentRecord = z.infer<typeof ConsentRecord>;

export const SuppressionReason = z.enum(["unsubscribe", "bounce", "complaint", "legal", "manual"]);
export type SuppressionReason = z.infer<typeof SuppressionReason>;

/** Do-not-contact for one recipient on one channel, whatever the purpose. */
export const SuppressionEntry = z.strictObject({
  id: Id,
  recipient: Recipient,
  channel: ConsentChannel,
  reason: SuppressionReason,
  at: IsoTimestamp,
  evidenceRef: Evidence,
});
export type SuppressionEntry = z.infer<typeof SuppressionEntry>;

export const LiftRequest = z.strictObject({
  suppressionId: Id,
  /** The fresh, explicit consent record that justifies the lift. */
  consentRecordId: Id,
  /** Who lifted it: the person at the console or the consent-capture handler, never an agent. */
  by: Id,
});
export type LiftRequest = z.infer<typeof LiftRequest>;

/** What the gate is asked to send. Strict: an unknown key is refused, not ignored. */
export const SendCampaign = z.strictObject({
  id: Id,
  /** The consent purpose this send relies on. */
  purpose: Purpose,
  /** Hash of the exact content: every variant, subject line and link. Changing it voids approval. */
  contentHash: Sha256Hex,
  requestedBy: Id,
  legalApprovalId: Id.optional(),
});
export type SendCampaign = z.infer<typeof SendCampaign>;

const EMAIL =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/;

/**
 * One canonical spelling per address, or undefined when `raw` is not a single plain address.
 * Display names, lists, quotes, whitespace inside and non-ASCII are all refused: a recipient
 * field that looks like "a@example.com, c@example.com" or carries a newline is an injection, not a person.
 */
export function normalizeRecipient(channel: ConsentChannel, raw: string): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 320) return undefined;
  const v = raw.trim();
  switch (channel) {
    case "email": {
      const e = v.toLowerCase();
      return e.length <= 254 && EMAIL.test(e) ? e : undefined;
    }
    case "sms": {
      const p = v.replace(/[\s().-]/g, "");
      return /^\+[1-9][0-9]{6,14}$/.test(p) ? p : undefined;
    }
    case "social-dm": {
      const h = v.toLowerCase();
      return /^@?[a-z0-9._-]{1,64}$/.test(h) ? h.replace(/^@/, "") : undefined;
    }
  }
}

const keyOf = (channel: ConsentChannel, recipient: string) => `${channel}\n${recipient}`;

export interface LiftEntry extends LiftRequest {
  at: string;
}

/**
 * The consent and suppression books. In memory: a deployment backs them with the vault store and
 * keeps them append-only. Writers are the consent-capture path (form handler, console) and the
 * unsubscribe handler; an agent's tools only ever get `SendGate`.
 */
export class ConsentRegistry {
  private readonly consents = new Map<string, ConsentRecord[]>();
  private readonly suppressions = new Map<string, SuppressionEntry[]>();
  private readonly lifts = new Map<string, LiftEntry>();
  private readonly consentIds = new Set<string>();
  private readonly suppressionIds = new Map<string, SuppressionEntry>();

  constructor(private readonly clock: Clock = systemClock) {}

  /**
   * Store an opt-in. It never lifts a suppression: a later opt-in without `liftSuppression` is
   * stored and stays inert.
   */
  recordConsent(input: unknown): ConsentRecord {
    const p = ConsentRecord.safeParse(input);
    if (!p.success) throw new ComplianceError("invalid-record", `consent: ${firstIssue(p.error)}`);
    const rec = p.data;
    const recipient = normalizeRecipient(rec.channel, rec.recipient);
    if (!recipient) {
      throw new ComplianceError("invalid-record", "consent: recipient is not a valid address");
    }
    if (Date.parse(rec.grantedAt) > this.clock.now().getTime() + CLOCK_SKEW_MS) {
      throw new ComplianceError("invalid-record", "consent: grantedAt is in the future");
    }
    if (rec.expiresAt !== undefined && Date.parse(rec.expiresAt) <= Date.parse(rec.grantedAt)) {
      throw new ComplianceError("invalid-record", "consent: expiresAt is not after grantedAt");
    }
    if (this.consentIds.has(rec.id)) {
      throw new ComplianceError("duplicate-id", `consent: id ${rec.id} is already recorded`);
    }
    this.consentIds.add(rec.id);
    const stored = { ...rec, recipient };
    const key = keyOf(rec.channel, recipient);
    this.consents.set(key, [...(this.consents.get(key) ?? []), stored]);
    return stored;
  }

  /** Always allowed to narrow: an unsubscribe, bounce, complaint or legal block takes effect now. */
  suppress(input: unknown): SuppressionEntry {
    const p = SuppressionEntry.safeParse(input);
    if (!p.success) {
      throw new ComplianceError("invalid-record", `suppression: ${firstIssue(p.error)}`);
    }
    const entry = p.data;
    const recipient = normalizeRecipient(entry.channel, entry.recipient);
    if (!recipient) {
      throw new ComplianceError("invalid-record", "suppression: recipient is not a valid address");
    }
    if (this.suppressionIds.has(entry.id)) {
      throw new ComplianceError("duplicate-id", `suppression: id ${entry.id} is already recorded`);
    }
    const stored = { ...entry, recipient };
    this.suppressionIds.set(entry.id, stored);
    const key = keyOf(entry.channel, recipient);
    this.suppressions.set(key, [...(this.suppressions.get(key) ?? []), stored]);
    return stored;
  }

  /**
   * The only way a suppression ends. Only an unsubscribe can be lifted (a bounce, a complaint or a
   * legal block cannot), and only by a consent record for the same recipient and channel that was
   * granted strictly after the suppression and is still valid.
   */
  liftSuppression(input: unknown): LiftEntry {
    const p = LiftRequest.safeParse(input);
    if (!p.success) throw new ComplianceError("invalid-record", `lift: ${firstIssue(p.error)}`);
    const req = p.data;
    const sup = this.suppressionIds.get(req.suppressionId);
    if (!sup) throw new ComplianceError("unknown-record", "lift: no such suppression");
    if (this.lifts.has(sup.id)) {
      throw new ComplianceError("not-liftable", "lift: the suppression is already lifted");
    }
    if (sup.reason !== "unsubscribe") {
      throw new ComplianceError("not-liftable", `lift: a ${sup.reason} suppression is permanent`);
    }
    const key = keyOf(sup.channel, sup.recipient);
    const consent = (this.consents.get(key) ?? []).find((c) => c.id === req.consentRecordId);
    if (!consent) {
      throw new ComplianceError(
        "unknown-record",
        "lift: that consent record is not for this recipient",
      );
    }
    const now = this.clock.now().getTime();
    if (Date.parse(consent.grantedAt) <= Date.parse(sup.at)) {
      throw new ComplianceError(
        "stale-consent",
        "lift: the consent is not newer than the suppression",
      );
    }
    if (consent.expiresAt !== undefined && Date.parse(consent.expiresAt) <= now) {
      throw new ComplianceError("stale-consent", "lift: the consent has expired");
    }
    const lift = { ...req, at: new Date(now).toISOString() };
    this.lifts.set(sup.id, lift);
    return lift;
  }

  /** The suppression that blocks this recipient now, if any. A lifted one no longer blocks. */
  activeSuppression(channel: ConsentChannel, recipient: string): SuppressionEntry | undefined {
    return (this.suppressions.get(keyOf(channel, recipient)) ?? []).find(
      (s) => !this.lifts.has(s.id),
    );
  }

  /**
   * The newest opt-in that counts for this purpose, or `expired` when the only ones that would
   * have counted have lapsed. Consent granted at or before the latest suppression is void even
   * after a lift: someone who unsubscribed and came back for one purpose has not come back for
   * the others.
   */
  consentFor(
    channel: ConsentChannel,
    recipient: string,
    purpose: string,
  ): { record: ConsentRecord } | { expired: ConsentRecord } | undefined {
    const key = keyOf(channel, recipient);
    const cutoff = Math.max(
      -Infinity,
      ...(this.suppressions.get(key) ?? []).map((s) => Date.parse(s.at)),
    );
    const now = this.clock.now().getTime();
    const mine = (this.consents.get(key) ?? [])
      .filter((c) => c.purpose === purpose && Date.parse(c.grantedAt) > cutoff)
      .filter((c) => Date.parse(c.grantedAt) <= now + CLOCK_SKEW_MS)
      .sort((a, b) => Date.parse(b.grantedAt) - Date.parse(a.grantedAt));
    const live = mine.find((c) => c.expiresAt === undefined || Date.parse(c.expiresAt) > now);
    if (live) return { record: live };
    return mine[0] ? { expired: mine[0] } : undefined;
  }
}

export type RefusalReason =
  | "invalid-campaign"
  | "invalid-recipient"
  | "duplicate"
  | "suppressed"
  | "no-consent"
  | "consent-expired"
  | "no-legal-approval"
  | "legal-approval-invalid"
  | "audit-unavailable";

export type SendDecision =
  | { allowed: true; recipient: string; consentRecordId: string; legalApprovalId: string }
  | {
      allowed: false;
      recipient: string;
      reason: RefusalReason;
      /** For a legal refusal, which check failed. */
      detail?: string;
      suppressionId?: string;
      consentRecordId?: string;
    };

export interface SendListResult {
  allowed: { recipient: string; consentRecordId: string }[];
  refused: { recipient: string; reason: RefusalReason; detail?: string }[];
  refusedByReason: Partial<Record<RefusalReason, number>>;
}

export interface SendGateOptions {
  registry: ConsentRegistry;
  /** Every decision is appended here. If the append fails the decision is a refusal. */
  audit: AuditPort;
  legal: LegalApprovalPort;
  clock?: Clock;
  actor?: string;
}

/** A list this long is a mistake or an attack; the gate refuses it whole rather than crawl it. */
export const MAX_RECIPIENTS = 100_000;

type LegalResult =
  | { ok: true; id: string }
  | { ok: false; reason: "no-legal-approval" | "legal-approval-invalid"; detail?: string };

export class SendGate {
  private readonly registry: ConsentRegistry;
  private readonly audit: AuditPort;
  private readonly legal: LegalApprovalPort;
  private readonly clock: Clock;
  private readonly actor: string;

  constructor(opts: SendGateOptions) {
    this.registry = opts.registry;
    this.audit = opts.audit;
    this.legal = opts.legal;
    this.clock = opts.clock ?? systemClock;
    this.actor = opts.actor ?? "send-gate";
  }

  /** Decide one recipient. Call it immediately before each hand-off to the mail or message API. */
  async check(
    recipient: string,
    channel: ConsentChannel,
    campaign: unknown,
  ): Promise<SendDecision> {
    const c = SendCampaign.safeParse(campaign);
    if (!c.success) {
      return this.finish(
        { allowed: false, recipient, reason: "invalid-campaign" },
        channel,
        undefined,
      );
    }
    return this.decide(recipient, channel, c.data, await this.legalFor(c.data));
  }

  /**
   * Decide a whole list. Nothing on the allowed side is outside the opt-in list; every refused
   * recipient has a reason. Duplicates (after normalisation) are sent to once at most.
   */
  async checkList(
    recipients: readonly string[],
    channel: ConsentChannel,
    campaign: unknown,
  ): Promise<SendListResult> {
    if (recipients.length > MAX_RECIPIENTS) {
      throw new ComplianceError("list-too-large", `a send list is limited to ${MAX_RECIPIENTS}`);
    }
    const c = SendCampaign.safeParse(campaign);
    const legal = c.success ? await this.legalFor(c.data) : undefined;
    const out: SendListResult = { allowed: [], refused: [], refusedByReason: {} };
    const seen = new Set<string>();
    for (const r of recipients) {
      const norm = typeof r === "string" ? normalizeRecipient(channel, r) : undefined;
      let d: SendDecision;
      if (!c.success || !legal) {
        d = await this.finish(
          { allowed: false, recipient: r, reason: "invalid-campaign" },
          channel,
          undefined,
        );
      } else if (norm !== undefined && seen.has(norm)) {
        d = await this.finish(
          { allowed: false, recipient: norm, reason: "duplicate" },
          channel,
          c.data,
        );
      } else {
        if (norm !== undefined) seen.add(norm);
        d = await this.decide(r, channel, c.data, legal);
      }
      if (d.allowed) {
        out.allowed.push({ recipient: d.recipient, consentRecordId: d.consentRecordId });
      } else {
        out.refused.push({
          recipient: d.recipient,
          reason: d.reason,
          ...(d.detail !== undefined ? { detail: d.detail } : {}),
        });
        out.refusedByReason[d.reason] = (out.refusedByReason[d.reason] ?? 0) + 1;
      }
    }
    return out;
  }

  private async legalFor(c: SendCampaign): Promise<LegalResult> {
    if (c.legalApprovalId === undefined) return { ok: false, reason: "no-legal-approval" };
    let raw: unknown;
    try {
      raw = await this.legal.get(c.legalApprovalId);
    } catch {
      return { ok: false, reason: "legal-approval-invalid", detail: "lookup-failed" };
    }
    const v = verifyLegalApproval(raw, c, this.clock.now());
    if (v.ok) return { ok: true, id: v.record.id };
    return v.reason === "missing"
      ? { ok: false, reason: "no-legal-approval", detail: "missing" }
      : { ok: false, reason: "legal-approval-invalid", detail: v.reason };
  }

  /** Order matters only for the reason reported: suppression is looked at before anything else. */
  private async decide(
    raw: string,
    channel: ConsentChannel,
    c: SendCampaign,
    legal: LegalResult,
  ): Promise<SendDecision> {
    const recipient = typeof raw === "string" ? normalizeRecipient(channel, raw) : undefined;
    if (recipient === undefined) {
      return this.finish(
        { allowed: false, recipient: String(raw), reason: "invalid-recipient" },
        channel,
        c,
      );
    }
    const sup = this.registry.activeSuppression(channel, recipient);
    if (sup) {
      return this.finish(
        { allowed: false, recipient, reason: "suppressed", suppressionId: sup.id },
        channel,
        c,
      );
    }
    if (!legal.ok) {
      return this.finish(
        {
          allowed: false,
          recipient,
          reason: legal.reason,
          ...(legal.detail !== undefined ? { detail: legal.detail } : {}),
        },
        channel,
        c,
      );
    }
    const found = this.registry.consentFor(channel, recipient, c.purpose);
    if (!found) return this.finish({ allowed: false, recipient, reason: "no-consent" }, channel, c);
    if ("expired" in found) {
      return this.finish(
        { allowed: false, recipient, reason: "consent-expired", consentRecordId: found.expired.id },
        channel,
        c,
        legal.id,
      );
    }
    return this.finish(
      { allowed: true, recipient, consentRecordId: found.record.id, legalApprovalId: legal.id },
      channel,
      c,
      legal.id,
    );
  }

  /**
   * Write the audit entry, then return the decision. The audit is part of the decision: if it
   * cannot be written the send is refused, so nothing goes out unrecorded.
   */
  private async finish(
    d: SendDecision,
    channel: ConsentChannel,
    c: SendCampaign | undefined,
    legalApprovalId?: string,
  ): Promise<SendDecision> {
    try {
      await this.audit.append({
        actor: this.actor,
        action: d.allowed ? "send-gate.allow" : "send-gate.refuse",
        subject: c?.id ?? "unknown-campaign",
        data: {
          decision: d.allowed ? "allow" : "refuse",
          ...(d.allowed ? {} : { reason: d.reason }),
          ...(!d.allowed && d.detail !== undefined ? { detail: d.detail } : {}),
          channel,
          ...(c ? { purpose: c.purpose, contentHash: c.contentHash } : {}),
          // A pseudonym, not the address: audit entries are kept long and read by many people.
          recipientRef: sha256Hex(`${channel}\n${d.recipient.trim().toLowerCase()}`),
          ...(d.consentRecordId !== undefined ? { consentRecordId: d.consentRecordId } : {}),
          ...(!d.allowed && d.suppressionId !== undefined
            ? { suppressionId: d.suppressionId }
            : {}),
          ...(legalApprovalId !== undefined ? { legalApprovalId } : {}),
        },
      });
      return d;
    } catch {
      return { allowed: false, recipient: d.recipient, reason: "audit-unavailable" };
    }
  }
}
