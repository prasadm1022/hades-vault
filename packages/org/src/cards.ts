import { hashArgs, type ActionClass, type ApprovalCard, type ApprovalKind } from "@hades/schemas";
import { DEFAULT_CARD_TTL_SECONDS, nowIso, type OrgDeps } from "./context";
import { fail } from "./errors";
import type { CardLink, CardPurpose } from "./model";

export interface NewOrgCard {
  purpose: CardPurpose;
  kind: ApprovalKind;
  subjectId: string;
  /** Pseudo-tool naming the decision, e.g. "org.charter.confirm". The card is bound to it and args. */
  tool: string;
  /** The stored state the decision is about. Its hash is checked again when the decision is applied. */
  args: unknown;
  title: string;
  summary: string;
  facts: Record<string, string>;
  ticketId?: string;
  actionClass?: ActionClass;
  stepUp?: boolean;
  secondApprover?: boolean;
  payload?: Record<string, unknown>;
}

/** A decision by nobody, by org itself or by the requester is not a human decision. */
export function assertHumanDecision(card: ApprovalCard): void {
  const by = (card.decidedBy ?? "").split(",").map((x) => x.trim());
  if (by.some((b) => !b || b === card.requestedBy || b === "org")) {
    fail("card-not-approved", `card ${card.id} was not decided by a human`);
  }
}

export type CardResolution =
  | { outcome: "pending"; link: CardLink; card: ApprovalCard }
  | { outcome: "approved" | "denied" | "expired"; link: CardLink; card: ApprovalCard };

/**
 * Org-side approval cards. Every card is created from stored data by the caller; this helper binds
 * it to `hashArgs(tool, args)`, records what it decides, and on resolution re-checks kind, tool and
 * hash and applies a decision at most once. Pending cards past their expiry resolve as expired.
 */
export class OrgCards {
  constructor(private readonly deps: OrgDeps) {}

  async create(c: NewOrgCard): Promise<ApprovalCard> {
    const now = this.deps.clock.now();
    const ttl = this.deps.cardTtlSeconds ?? DEFAULT_CARD_TTL_SECONDS;
    const argsHash = hashArgs(c.tool, c.args);
    const card = await this.deps.approvals.request({
      kind: c.kind,
      actionClass: c.actionClass,
      title: c.title,
      summary: c.summary,
      facts: c.facts,
      tool: c.tool,
      argsHash,
      requestedBy: "org",
      ticketId: c.ticketId,
      requires: { stepUp: c.stepUp ?? true, secondApprover: c.secondApprover ?? false },
      expiresAt: new Date(now.getTime() + ttl * 1000).toISOString(),
    });
    this.deps.store.cardLinks.put({
      id: card.id,
      kind: c.kind,
      purpose: c.purpose,
      subjectId: c.subjectId,
      tool: c.tool,
      argsHash,
      payload: c.payload ?? {},
      createdAt: nowIso(this.deps),
    });
    return card;
  }

  /**
   * The card org already has open for this decision, so a second request does not ask the user
   * twice: one a human can still answer, or one they approved that has not been applied yet. A
   * denied or expired card is not reused; the caller asks again.
   */
  async openCard(purpose: CardPurpose, subjectId: string): Promise<ApprovalCard | undefined> {
    const open = this.deps.store.cardLinks.list({ purpose, subjectId }).find((l) => !l.appliedAt);
    const card = open ? await this.deps.approvals.get(open.id) : undefined;
    if (!card) return undefined;
    const live = Date.parse(card.expiresAt) > this.deps.clock.now().getTime();
    return (card.status === "pending" && live) || card.status === "approved" ? card : undefined;
  }

  /** Read the card's state. Throws on a card org did not create, a kind/tool/hash mismatch or reuse. */
  async resolve(cardId: string, purpose: CardPurpose): Promise<CardResolution> {
    const link = this.deps.store.cardLinks.get(cardId);
    if (!link) return fail("not-found", `card ${cardId} was not created by org`);
    if (link.purpose !== purpose) fail("card-mismatch", `card ${cardId} is not a ${purpose} card`);
    if (link.appliedAt) fail("card-already-applied", `card ${cardId} was already applied`);
    const card = await this.deps.approvals.get(cardId);
    if (!card) return fail("not-found", `card ${cardId} not found in approvals`);
    if (card.kind !== link.kind || card.tool !== link.tool || card.argsHash !== link.argsHash) {
      fail("card-mismatch", `card ${cardId} does not match what org asked for`);
    }
    const expired = Date.parse(card.expiresAt) <= this.deps.clock.now().getTime();
    switch (card.status) {
      case "approved": {
        // Only a human decision counts, and only one made before expiry.
        const decidedInTime = card.decidedAt
          ? Date.parse(card.decidedAt) <= Date.parse(card.expiresAt)
          : !expired;
        if (!decidedInTime) return { outcome: "expired", link, card };
        assertHumanDecision(card);
        return { outcome: "approved", link, card };
      }
      case "pending":
        return expired ? { outcome: "expired", link, card } : { outcome: "pending", link, card };
      case "denied":
        return { outcome: "denied", link, card };
      case "expired":
        return { outcome: "expired", link, card };
      case "consumed":
        return fail("card-already-applied", `card ${cardId} was already consumed`);
    }
  }

  /** The stored state still hashes to what the card showed the human. */
  assertArgs(link: CardLink, args: unknown): void {
    if (hashArgs(link.tool, args) !== link.argsHash) {
      fail("card-mismatch", `state changed since card ${link.id} was shown; request a new card`);
    }
  }

  markApplied(link: CardLink, outcome: "approved" | "denied" | "expired"): void {
    this.deps.store.cardLinks.put({ ...link, appliedAt: nowIso(this.deps), outcome });
  }
}
