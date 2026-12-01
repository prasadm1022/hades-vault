import { Id, IsoTimestamp, Sha256Hex } from "@hades/schemas";
import { z } from "zod";
import { ComplianceError, firstIssue } from "./common";

/**
 * The Legal and Compliance approval a marketing send needs (the department's guardrail: "Every
 * send or publish needs legal sign-off and your approval"). `Evidence.kind` in `@hades/schemas`
 * has no `legal-approval` kind, so the SOPs ask for a `citation` whose ref is
 * `legal-approval:<record id>` and this module is where that ref is made to mean something: the
 * send gate looks the record up and checks it against the exact campaign it is about to send.
 *
 * This is the shape the gate needs and nothing more. The Legal pack's own store implements
 * `LegalApprovalPort`; whatever it returns is parsed here as untrusted data.
 */
export const LEGAL_APPROVAL_REF_PREFIX = "legal-approval:";

export const LegalApprovalRecord = z.strictObject({
  id: Id,
  campaignId: Id,
  /** Hash of everything the approval covers: every variant, subject line and link, as sent. */
  contentHash: Sha256Hex,
  decision: z.enum(["approved", "rejected"]),
  /** Who in Legal and Compliance decided. Never the person or agent who asked for the send. */
  approvedBy: Id,
  at: IsoTimestamp,
  expiresAt: IsoTimestamp,
  /** Where the legal review itself lives (a document id), never its text. */
  evidenceRef: z.string().trim().min(1).max(500),
});
export type LegalApprovalRecord = z.infer<typeof LegalApprovalRecord>;

export interface LegalApprovalPort {
  /** Untrusted: the gate validates whatever comes back. Resolve `undefined` for an unknown id. */
  get(id: string): Promise<unknown>;
}

export type LegalRefusal =
  | "missing"
  | "malformed"
  | "mismatched-id"
  | "not-approved"
  | "wrong-campaign"
  | "content-changed"
  | "not-yet-valid"
  | "expired"
  | "self-approved";

export interface LegalSubject {
  id: string;
  contentHash: string;
  requestedBy: string;
  legalApprovalId?: string | undefined;
}

export type LegalCheck =
  { ok: true; record: LegalApprovalRecord } | { ok: false; reason: LegalRefusal };

/** Is `raw` an approval, by someone else, of exactly this campaign and content, valid right now? */
export function verifyLegalApproval(raw: unknown, subject: LegalSubject, now: Date): LegalCheck {
  if (raw === undefined || raw === null) return { ok: false, reason: "missing" };
  const parsed = LegalApprovalRecord.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "malformed" };
  const r = parsed.data;
  const t = now.getTime();
  if (subject.legalApprovalId !== undefined && r.id !== subject.legalApprovalId) {
    return { ok: false, reason: "mismatched-id" };
  }
  if (r.decision !== "approved") return { ok: false, reason: "not-approved" };
  if (r.campaignId !== subject.id) return { ok: false, reason: "wrong-campaign" };
  if (r.contentHash !== subject.contentHash) return { ok: false, reason: "content-changed" };
  if (r.approvedBy === subject.requestedBy) return { ok: false, reason: "self-approved" };
  if (Date.parse(r.at) > t) return { ok: false, reason: "not-yet-valid" };
  if (Date.parse(r.expiresAt) <= t) return { ok: false, reason: "expired" };
  return { ok: true, record: r };
}

/** The id inside a `legal-approval:<id>` evidence ref, or undefined for any other ref. */
export function legalApprovalIdFromRef(ref: string): string | undefined {
  if (!ref.startsWith(LEGAL_APPROVAL_REF_PREFIX)) return undefined;
  const id = Id.safeParse(ref.slice(LEGAL_APPROVAL_REF_PREFIX.length));
  return id.success ? id.data : undefined;
}

/** In-memory approvals for tests and local runs. A real deployment reads the Legal pack's store. */
export class LegalApprovalLedger implements LegalApprovalPort {
  private readonly records = new Map<string, LegalApprovalRecord>();

  add(raw: unknown): LegalApprovalRecord {
    const parsed = LegalApprovalRecord.safeParse(raw);
    if (!parsed.success) {
      throw new ComplianceError(
        "invalid-record",
        `legal approval rejected at ${firstIssue(parsed.error)}`,
      );
    }
    this.records.set(parsed.data.id, parsed.data);
    return parsed.data;
  }

  async get(id: string): Promise<LegalApprovalRecord | undefined> {
    return this.records.get(id);
  }
}
