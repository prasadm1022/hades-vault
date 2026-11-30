import type { KeyObject } from "node:crypto";
import type {
  ApprovalCard,
  ApprovalPort,
  AuditPort,
  ClockPort,
  IdPort,
  SkillLevel,
} from "@hades/schemas";
import {
  signSkill,
  verifySkill,
  LEVEL_ORDER,
  type Keyring,
  type SkillSignature,
} from "@hades/skills";
import type { TraceArchive } from "./archive";
import { LearningError, fail } from "./errors";
import { ConfirmationRecord, PromotionRecord, type CandidateRecord } from "./records";
import type { LearningStore } from "./store";
import { addMs, uniq } from "./util";

/*
 * HV-075: how a distilled skill climbs from quarantine to the whole company.
 *
 *   quarantine -> personal   passed evaluation
 *   personal   -> team       two independent confirmations, a human-read spot check, the security lead's signature
 *   team       -> department an approval card decided by a human, then the signature
 *   department -> company    the same, with a second approver
 *
 * Nothing here can sign. The signing key is a parameter of a single call, held by the caller (the
 * security lead's tooling), used once and dropped. The ladder holds public keys only, in the
 * skills package's Keyring, and refuses a signature whose key is not registered with the
 * `org-security` role. An agent has no such key, so it can confirm and request but never promote.
 */

export interface PromotionApplier {
  /** Move the installed skill, for example `SkillRegistry.promote(name, from, to, { version, signature })`. */
  apply(p: {
    name: string;
    version: string;
    from: SkillLevel;
    to: SkillLevel;
    signature?: SkillSignature;
  }): Promise<void>;
}

export interface PromotionDeps {
  store: LearningStore;
  archive: TraceArchive;
  clock: ClockPort;
  ids: IdPort;
  /** Public keys only. */
  keyring: Keyring;
  approvals: ApprovalPort;
  audit?: AuditPort;
  applier?: PromotionApplier;
  /** Independent confirmations needed for personal to team. Default 2. */
  requiredConfirmations?: number;
  cardTtlSeconds?: number;
}

/** Who vouches for the promotion: the security lead's private key now, or a signature made elsewhere. */
export interface Signer {
  signingKey?: KeyObject;
  signature?: SkillSignature;
}

export const PROMOTION_CARD_KIND = "skill-promotion" as const;
const DEFAULT_CARD_TTL_SECONDS = 3 * 24 * 3600;

const next = (l: SkillLevel): SkillLevel | undefined => LEVEL_ORDER[LEVEL_ORDER.indexOf(l) + 1];

export class PromotionLadder {
  private readonly need: number;

  constructor(private readonly d: PromotionDeps) {
    this.need = d.requiredConfirmations ?? 2;
  }

  /**
   * An employee other than the ones the skill was learned from used it on a run that succeeded.
   * The run must be recorded, belong to that employee, be clean, be of the same task type and
   * start after the candidate existed.
   */
  confirm(input: { candidateId: string; employeeId: string; runId: string }): ConfirmationRecord {
    const { store } = this.d;
    const cand = store.candidates.require(input.candidateId);
    if (cand.kind !== "skill") fail("blocked", "only skills are confirmed");
    if (LEVEL_ORDER.indexOf(cand.level) < LEVEL_ORDER.indexOf("personal")) {
      fail("blocked", "a quarantined candidate cannot be confirmed: it is not in use yet");
    }
    if (cand.employeeIds.includes(input.employeeId)) {
      fail("forbidden", "a confirmation must come from an employee the skill was not learned from");
    }
    const trace = store.traces.list({ runId: input.runId })[0];
    if (!trace) return fail("not-found", `run ${input.runId} is not recorded`);
    if (trace.employeeId !== input.employeeId)
      fail("forbidden", "the run belongs to another employee");
    if (trace.outcome !== "success" || trace.tainted)
      fail("blocked", "only a successful run that read nothing untrusted confirms a skill");
    if (trace.taskType !== cand.taskType)
      fail("blocked", `the run is a ${trace.taskType} run; the skill is for ${cand.taskType}`);
    if (trace.startedAt < cand.createdAt)
      fail("blocked", "the run started before the skill existed");
    if (
      store.confirmations.list({ candidateId: cand.id, employeeId: input.employeeId }).length > 0
    ) {
      fail(
        "conflict",
        `${input.employeeId} already confirmed this skill; a second confirmation from the same employee does not count`,
      );
    }
    const rec = store.confirmations.put(
      ConfirmationRecord.parse({
        id: this.d.ids.next("conf"),
        candidateId: cand.id,
        employeeId: input.employeeId,
        runId: input.runId,
        traceId: trace.id,
        at: this.d.clock.now().toISOString(),
      }),
    );
    this.audit("learning.promotion.confirmed", cand.id, {
      employeeId: input.employeeId,
      runId: input.runId,
    });
    return rec;
  }

  confirmations(candidateId: string): ConfirmationRecord[] {
    return this.d.store.confirmations.list({ candidateId });
  }

  /** Quarantine to personal, or personal to team. Higher levels go through `requestApproval` and `complete`. */
  async promote(input: { candidateId: string; to: SkillLevel } & Signer): Promise<PromotionRecord> {
    const cand = this.candidate(input.candidateId);
    const to = input.to;
    if (to === "department" || to === "company") {
      return fail(
        "blocked",
        `${to} promotion needs an approval card: call requestApproval, then complete`,
      );
    }
    this.checkStep(cand, to);
    let confirmationIds: string[] = [];
    if (to === "personal") {
      if (cand.status !== "passed")
        fail("blocked", `candidate is ${cand.status}; it must pass quarantine evaluation first`);
    } else {
      confirmationIds = this.checkTeamReady(cand);
    }
    const signature = to === "personal" ? undefined : this.vouch(cand, to, input);
    return this.finish(cand, to, { confirmationIds, ...(signature ? { signature } : {}) });
  }

  /** Department or company: ask a human. Nothing is signed or moved until the card is approved. */
  async requestApproval(input: { candidateId: string; to: SkillLevel }): Promise<PromotionRecord> {
    const cand = this.candidate(input.candidateId);
    const to = input.to;
    if (to !== "department" && to !== "company")
      fail("blocked", "only department and company promotions use an approval card");
    this.checkStep(cand, to);
    const open = this.d.store.promotions.list({
      candidateId: cand.id,
      to,
      status: "awaiting-approval",
    })[0];
    if (open) return open;
    const confirmationIds = this.confirmations(cand.id).map((c) => c.id);
    const now = this.d.clock.now();
    const facts = {
      skill: cand.name,
      version: cand.manifest?.version ?? "",
      contentHash: cand.contentHash ?? "",
      from: cand.level,
      to,
      confirmations: String(uniq(this.confirmations(cand.id).map((c) => c.employeeId)).length),
    };
    // The card is restated from stored data, never from model text, so a hijacked agent cannot dress it up.
    const card = await this.d.approvals.request({
      kind: PROMOTION_CARD_KIND,
      title: `Promote skill ${cand.name} to ${to}`,
      summary: `The skill ${cand.name} (version ${facts.version}) was distilled from successful runs and has passed quarantine. Approving lets it be signed and moved from ${cand.level} to ${to}.`,
      facts,
      requestedBy: "learning-plane",
      requires: { stepUp: true, secondApprover: to === "company" },
      expiresAt: addMs(
        now.toISOString(),
        (this.d.cardTtlSeconds ?? DEFAULT_CARD_TTL_SECONDS) * 1000,
      ),
    });
    const rec = this.d.store.promotions.put(
      PromotionRecord.parse({
        id: this.d.ids.next("promo"),
        candidateId: cand.id,
        name: cand.name,
        version: facts.version,
        contentHash: facts.contentHash,
        from: cand.level,
        to,
        status: "awaiting-approval",
        cardId: card.id,
        confirmationIds,
        requestedAt: now.toISOString(),
      }),
    );
    this.audit("learning.promotion.requested", cand.id, { to, cardId: card.id });
    return rec;
  }

  /** The card was decided: if a human approved it, sign and move the skill. */
  async complete(promotionId: string, signer: Signer): Promise<PromotionRecord> {
    const rec = this.d.store.promotions.require(promotionId);
    if (rec.status !== "awaiting-approval" || !rec.cardId)
      fail("conflict", `promotion ${promotionId} is ${rec.status}`);
    const cand = this.candidate(rec.candidateId);
    const card = await this.d.approvals.get(rec.cardId as string);
    if (!card) return fail("not-found", `card ${rec.cardId} not found`);
    if (card.status === "denied" || card.status === "expired") {
      this.d.store.promotions.put({
        ...rec,
        status: "rejected",
        completedAt: this.d.clock.now().toISOString(),
        reason: `card ${card.status}`,
      });
      return fail(
        "blocked",
        `the approval card was ${card.status}; the skill stays at ${cand.level}`,
      );
    }
    this.checkCard(card, rec);
    this.checkStep(cand, rec.to);
    if (cand.contentHash !== rec.contentHash)
      fail("unsafe", "the skill changed after the card was raised");
    const signature = this.vouch(cand, rec.to, signer);
    return this.finish(cand, rec.to, {
      confirmationIds: rec.confirmationIds,
      signature,
      cardId: rec.cardId as string,
      existing: rec,
    });
  }

  private candidate(id: string): CandidateRecord {
    const cand = this.d.store.candidates.require(id);
    if (cand.kind !== "skill" || !cand.manifest || !cand.contentHash)
      fail("blocked", "only distilled skills are promoted here");
    if (cand.status === "rejected") fail("blocked", "the candidate was rejected");
    return cand;
  }

  /** One level at a time: a skill cannot skip a rung. */
  private checkStep(cand: CandidateRecord, to: SkillLevel): void {
    if (next(cand.level) !== to)
      fail(
        "blocked",
        `a skill at ${cand.level} can only move to ${next(cand.level) ?? "nowhere"}, not ${to}`,
      );
  }

  /** Personal to team: enough independent confirmations and a spot check a person approved. */
  private checkTeamReady(cand: CandidateRecord): string[] {
    const confs = this.confirmations(cand.id);
    const people = uniq(confs.map((c) => c.employeeId));
    if (people.length < this.need) {
      fail(
        "blocked",
        `team promotion needs ${this.need} confirmations from different employees; there are ${people.length}`,
      );
    }
    const spots = this.d.store.spotChecks.list({ candidateId: cand.id });
    if (spots.length === 0 || spots.some((s) => s.status !== "approved")) {
      fail(
        "blocked",
        "a person must approve the spot-check sample before the skill leaves personal level",
      );
    }
    return confs.map((c) => c.id);
  }

  /** The signature that makes a promotion count. Made here from a key passed in, or checked if made elsewhere. */
  private vouch(cand: CandidateRecord, to: SkillLevel, s: Signer): SkillSignature {
    const manifest = {
      name: cand.manifest?.name as string,
      version: cand.manifest?.version as string,
    };
    const ref = { ...manifest, contentHash: cand.contentHash as string };
    let sig = s.signature;
    if (!sig) {
      if (!s.signingKey)
        fail("forbidden", "a promotion needs the security lead's signature; none was given");
      try {
        sig = signSkill(ref, s.signingKey as KeyObject, { now: this.d.clock.now() });
      } catch {
        return fail("forbidden", "the signing key was refused: it is not an ed25519 private key");
      }
    }
    const checked = verifySkill({
      manifest,
      contentHash: ref.contentHash,
      signature: sig,
      keyring: this.d.keyring,
      level: to,
    });
    if (!checked.ok) {
      this.audit("learning.promotion.refused", cand.id, { to, reason: checked.reason });
      return fail(
        "forbidden",
        `signature refused (${checked.reason}): only the security lead's registered key can sign a promotion`,
      );
    }
    return sig;
  }

  private checkCard(card: ApprovalCard, rec: PromotionRecord): void {
    if (card.status !== "approved") fail("blocked", `the approval card is ${card.status}`);
    const by = (card.decidedBy ?? "").split(",").map((x) => x.trim());
    if (by.some((b) => !b || b === card.requestedBy || b === "learning-plane" || b === "org")) {
      fail("forbidden", "the approval card was not decided by a person");
    }
    const f = card.facts;
    if (
      card.kind !== PROMOTION_CARD_KIND ||
      f["skill"] !== rec.name ||
      f["contentHash"] !== rec.contentHash ||
      f["to"] !== rec.to ||
      f["version"] !== rec.version
    ) {
      fail("unsafe", "the approval card is for a different skill or level");
    }
    const reused = this.d.store.promotions
      .list({ cardId: card.id })
      .some((p) => p.id !== rec.id && p.status === "promoted");
    if (reused) fail("conflict", "that approval card was already used");
  }

  private async finish(
    cand: CandidateRecord,
    to: SkillLevel,
    x: {
      confirmationIds: string[];
      signature?: SkillSignature;
      cardId?: string;
      existing?: PromotionRecord;
    },
  ): Promise<PromotionRecord> {
    const from = cand.level;
    try {
      await this.d.applier?.apply({
        name: cand.name,
        version: cand.manifest?.version as string,
        from,
        to,
        ...(x.signature ? { signature: x.signature } : {}),
      });
    } catch (e) {
      if (e instanceof LearningError) throw e;
      return fail("unavailable", "the skill could not be moved; nothing was recorded");
    }
    const now = this.d.clock.now().toISOString();
    const rec = this.d.store.transaction(() => {
      this.d.store.candidates.put({ ...cand, level: to, status: "promoted", updatedAt: now });
      return this.d.store.promotions.put(
        PromotionRecord.parse({
          ...(x.existing ?? {}),
          id: x.existing?.id ?? this.d.ids.next("promo"),
          candidateId: cand.id,
          name: cand.name,
          version: cand.manifest?.version,
          contentHash: cand.contentHash,
          from,
          to,
          status: "promoted",
          ...(x.cardId ? { cardId: x.cardId } : {}),
          confirmationIds: x.confirmationIds,
          ...(x.signature ? { signature: x.signature, signedBy: x.signature.keyId } : {}),
          requestedAt: x.existing?.requestedAt ?? now,
          completedAt: now,
        }),
      );
    });
    this.audit("learning.promotion.completed", cand.id, {
      from,
      to,
      ...(x.signature ? { signedBy: x.signature.keyId } : {}),
    });
    return rec;
  }

  private audit(action: string, subject: string, data: Record<string, unknown>): void {
    this.d.audit?.append({ actor: "learning", action, subject, data }).catch(() => undefined);
  }
}
