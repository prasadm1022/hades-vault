/**
 * Approval cards and their lifecycle: pending -> approved | denied | expired, approved -> consumed.
 *
 * - `ApprovalService` implements `ApprovalPort` (request, get, list, wait, redeem). That port is
 *   what other packages get. It cannot decide anything.
 * - `ApprovalDecider` (decide, clearTaint) is a separate interface handed only to the console and
 *   CLI side. Approving a card that needs step-up requires a fresh presence proof; a card that
 *   needs a second approver needs two distinct humans; the requester can never decide its own card.
 * - Cards for tool calls are created only through `requestForCall`, which restates the call from
 *   vaultd's catalog and the exact structured arguments. `request` (the port) refuses
 *   `reserved-action` cards, so an agent cannot dress up a bad call with its own wording. Its
 *   decision cards may carry a pseudo-tool binding for their creator, but `redeem` and
 *   `findLiveForCall` look only at gateway tool cards, so such a binding never becomes a receipt.
 * - Cards expire to deny. Expiry is applied lazily on every read and by `sweep()`.
 */
import {
  ApprovalCard,
  hashArgs,
  isReserved,
  NewApprovalCard,
  type ActionClass,
  type ApprovalPort,
  type AuditPort,
  type CapabilityClaims,
  type ClockPort,
  type IdPort,
  type Receipt,
  type ToolCall,
} from "@hades/schemas";
import { z } from "zod";
import { renderFact, type ToolCatalog } from "./catalog";
import { ApprovalError, StepUpError } from "./errors";
import { isValidToolName } from "./grants";
import type { ReceiptBook } from "./receipts";
import type { PresenceVerifier } from "./stepup";
import { Mutex, type Store } from "./store";
import type { TaintTracker } from "./taint";

export const DEFAULT_CARD_TTL_MS = 24 * 60 * 60_000;
export const WEEKLY_CARD_TARGET = 25;

/**
 * What a gateway card was requested for: the run, the employee and the very token that asked
 * (its `jti`, which vaultd generates). Only that caller may redeem it (F3, F10). The token is part
 * of it because the issuer can mint another token for the same run and employee, for example
 * after a crash; that token has to ask again, so a card is never spent by a stand-in.
 */
export interface CardBinding {
  runId: string;
  employeeId: string;
  tokenId: string;
}

/** A binding as stored: a card from before F10 has no token, and so can never be redeemed. */
type StoredBinding = Omit<CardBinding, "tokenId"> & { tokenId?: string };

interface CardRecord {
  card: ApprovalCard;
  /** Humans who have approved so far (for second-approver cards). */
  approvals: string[];
  /** The credential factor each of them proved presence with, same order (F4). */
  factors?: string[];
  /** Gateway tool cards only. Cards stored before this field existed fall back to their facts. */
  bind?: StoredBinding;
}

/** The binding of a gateway card, or undefined when it has none and cannot be derived. */
function bindingOf(r: CardRecord): StoredBinding | undefined {
  if (r.bind) return r.bind;
  const employeeId = r.card.facts.employee;
  return typeof employeeId === "string" && employeeId.length > 0
    ? { runId: r.card.requestedBy, employeeId }
    : undefined;
}

const sameRunAndEmployee = (a: StoredBinding | undefined, b: Partial<CardBinding> | undefined) =>
  a !== undefined && b !== undefined && a.runId === b.runId && a.employeeId === b.employeeId;

/** The token too (F10). A card or a caller without a token id matches nothing: fail closed. */
const sameBinding = (a: StoredBinding | undefined, b: Partial<CardBinding> | undefined): boolean =>
  sameRunAndEmployee(a, b) &&
  typeof a?.tokenId === "string" &&
  a.tokenId.length > 0 &&
  a.tokenId === b?.tokenId;

export interface DecideInput {
  decision: "approve" | "deny";
  /** The human deciding, as authenticated by the console. */
  by: string;
  stepUp?: unknown;
}

/** Console/CLI side only. Never handed to the runtime or to agents. */
export interface ApprovalDecider {
  decide(cardId: string, input: DecideInput): Promise<ApprovalCard>;
  /** Clear a run's taint after a human has reviewed it. Requires step-up. */
  clearTaint(runId: string, by: string, stepUp: unknown): Promise<void>;
}

export interface Digest {
  generatedAt: string;
  pending: Array<Pick<ApprovalCard, "id" | "kind" | "title" | "expiresAt" | "actionClass">>;
  expiringWithin24h: number;
  weekly: { count: number; target: number; overTarget: boolean };
  text: string;
}

export interface ApprovalServiceOptions {
  store: Store;
  clock: ClockPort;
  ids: IdPort;
  audit: AuditPort;
  catalog: ToolCatalog;
  receipts: ReceiptBook;
  presence: PresenceVerifier;
  taint?: TaintTracker;
  /** Default and maximum card lifetime. Default 24 h for both. */
  defaultTtlMs?: number;
  maxTtlMs?: number;
  /** Action classes whose cards need two distinct approvers. Default none. */
  secondApproverFor?: ActionClass[];
  /**
   * Every approval, whatever the card asks for, needs a fresh presence proof. The daemon turns
   * this on: approval happens only in the console, with a presence check. Denials never need one.
   */
  requireStepUpForAll?: boolean;
  /** Schedules the expiry check for `wait`; injectable for tests. */
  schedule?: (fn: () => void, ms: number) => { cancel(): void };
  /**
   * The vault's scrubber. Card text is shown to a human and stored in plaintext, so a value the
   * vault holds must never reach it, whoever wrote the text (a caller's own wording, or an
   * argument of the call). Applied before text is clipped, so a value cannot straddle the cut and
   * leave a piece the scrubber no longer recognises. If it throws, the text is withheld.
   */
  redact?: (s: string) => string;
}

const PortCardInput = NewApprovalCard.extend({
  expiresAt: NewApprovalCard.shape.expiresAt.optional(),
});

const MAX_TITLE = 200;
const MAX_SUMMARY = 2000;

const defaultSchedule = (fn: () => void, ms: number): { cancel(): void } => {
  const t = setTimeout(fn, Math.min(Math.max(ms, 0), 2 ** 31 - 1));
  t.unref?.();
  return { cancel: () => clearTimeout(t) };
};

export class ApprovalService implements ApprovalPort, ApprovalDecider {
  private readonly lock = new Mutex();
  private readonly waiters = new Map<string, Set<(c: ApprovalCard) => void>>();
  private readonly defaultTtl: number;
  private readonly maxTtl: number;

  constructor(private readonly opts: ApprovalServiceOptions) {
    this.defaultTtl = opts.defaultTtlMs ?? DEFAULT_CARD_TTL_MS;
    this.maxTtl = opts.maxTtlMs ?? Math.max(this.defaultTtl, DEFAULT_CARD_TTL_MS);
  }

  private now(): Date {
    return this.opts.clock.now();
  }

  // ------------------------------------------------------------ creation

  /**
   * Port entry point, for decision cards (charter, sign-off, budget, veto override, new
   * department, ...). Two kinds of card exist and they never mix:
   *
   * - Gateway tool cards (`reserved-action`) are created only by `requestForCall`, restated from
   *   the catalog and bound to `hashArgs(tool, args)`. They are the only cards `redeem` turns into
   *   a receipt. The port cannot create one.
   * - Decision cards come through here. They may carry a decision binding: a pseudo-tool name and
   *   the hash of the state the human is shown, so their creator can prove, when it applies the
   *   decision, that nothing changed since (org does this). vaultd stores the binding and hands it
   *   back; it never means "an external write was approved", because `redeem` refuses every card
   *   that is not a gateway tool card. A binding may not name a tool the catalog knows, so a
   *   decision card cannot pose as the card of a real gateway tool.
   */
  async request(input: z.input<typeof PortCardInput>): Promise<ApprovalCard> {
    const p = PortCardInput.safeParse(input);
    if (!p.success) throw new ApprovalError("invalid card");
    const c = p.data;
    if (c.kind === "reserved-action") {
      throw new ApprovalError("tool-call cards are created by the gateway only");
    }
    if ((c.tool === undefined) !== (c.argsHash === undefined)) {
      throw new ApprovalError("a decision binding needs both a name and a hash");
    }
    if (c.tool !== undefined) {
      if (!isValidToolName(c.tool)) throw new ApprovalError("invalid decision binding");
      if (this.opts.catalog.has(c.tool)) {
        throw new ApprovalError("a decision card cannot name a gateway tool");
      }
    }
    const reserved = c.actionClass !== undefined && isReserved(c.actionClass);
    return this.create({
      ...c,
      title: renderFact(this.clean(c.title)).slice(0, MAX_TITLE),
      summary: renderFact(this.clean(c.summary)).slice(0, MAX_SUMMARY),
      facts: Object.fromEntries(
        Object.entries(c.facts)
          .slice(0, 32)
          .map(([k, v]) => [renderFact(this.clean(k)).slice(0, 64), renderFact(this.clean(v))]),
      ),
      requires: {
        // Requirements can only be strengthened here, never weakened.
        stepUp:
          c.requires.stepUp ||
          reserved ||
          c.kind === "credential" ||
          // Two approvers who prove nothing are one click twice.
          c.requires.secondApprover ||
          (c.actionClass !== undefined && this.needsSecond(c.actionClass)),
        secondApprover:
          c.requires.secondApprover ||
          (c.actionClass !== undefined && this.needsSecond(c.actionClass)),
      },
    });
  }

  /** Gateway-side: a card for an exact tool call, restated from the catalog. */
  async requestForCall(
    call: Pick<ToolCall, "tool" | "args">,
    claims: CapabilityClaims,
  ): Promise<ApprovalCard> {
    // The class and the hash come from the real call. Only the words shown to the human are
    // made from redacted arguments (redacted before the catalog clips them).
    const cls = this.opts.catalog.classify(call);
    const d = this.opts.catalog.describe({
      tool: call.tool,
      args: this.cleanDeep(call.args) as Record<string, unknown>,
    });
    const facts: Record<string, string> = {};
    for (const [k, v] of Object.entries(d.facts)) facts[this.clean(k)] = this.clean(v);
    // What the human should know about taint before approving: the work's history, including
    // taint that someone already cleared (a run that is tainted now never gets a card).
    const history = await this.opts.taint?.historyFacts({
      runId: claims.sub,
      employeeId: claims.employeeId,
      ...(claims.ticketId !== undefined ? { ticketId: claims.ticketId } : {}),
    });
    for (const [k, v] of Object.entries(history ?? {})) facts[k] = renderFact(this.clean(v));
    return this.create(
      {
        kind: "reserved-action",
        actionClass: cls,
        title: this.clean(d.title).slice(0, MAX_TITLE),
        summary: this.clean(d.summary).slice(0, MAX_SUMMARY),
        facts: {
          ...facts,
          run: claims.sub,
          employee: claims.employeeId,
          ...(claims.ticketId ? { ticket: claims.ticketId } : {}),
        },
        tool: call.tool,
        argsHash: hashArgs(call.tool, call.args),
        requestedBy: claims.sub,
        ...(claims.ticketId !== undefined ? { ticketId: claims.ticketId } : {}),
        requires: { stepUp: true, secondApprover: this.needsSecond(cls) },
      },
      { runId: claims.sub, employeeId: claims.employeeId, tokenId: claims.jti },
    );
  }

  /** Run the vault scrubber over text meant for a human. Fails closed. */
  private clean(s: string): string {
    const r = this.opts.redact;
    if (!r) return s;
    try {
      return r(s);
    } catch {
      return "[REDACTED:unscrubbable]";
    }
  }

  private cleanDeep(v: unknown, depth = 0): unknown {
    if (typeof v === "string") return this.clean(v);
    if (v === null || typeof v !== "object") return v;
    if (depth >= 8) return "[REDACTED:too-deep]";
    if (Array.isArray(v)) return v.map((x) => this.cleanDeep(x, depth + 1));
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [this.clean(k), this.cleanDeep(x, depth + 1)]),
    );
  }

  private needsSecond(cls: ActionClass): boolean {
    return (this.opts.secondApproverFor ?? []).includes(cls);
  }

  private async create(
    c: Omit<ApprovalCard, "id" | "status" | "createdAt" | "expiresAt"> & { expiresAt?: string },
    bind?: CardBinding,
  ): Promise<ApprovalCard> {
    const now = this.now();
    const maxExp = now.getTime() + this.maxTtl;
    let exp = c.expiresAt !== undefined ? Date.parse(c.expiresAt) : now.getTime() + this.defaultTtl;
    if (!(exp > now.getTime())) throw new ApprovalError("card would already be expired");
    exp = Math.min(exp, maxExp);
    const card = ApprovalCard.parse({
      ...c,
      id: this.opts.ids.next("card"),
      status: "pending",
      createdAt: now.toISOString(),
      expiresAt: new Date(exp).toISOString(),
    });
    await this.opts.store.put(`cards/${card.id}`, {
      card,
      approvals: [],
      ...(bind ? { bind } : {}),
    } satisfies CardRecord);
    await this.opts.audit.append({
      actor: "vaultd",
      action: "approval.requested",
      subject: card.id,
      data: {
        cardId: card.id,
        kind: card.kind,
        class: card.actionClass,
        tool: card.tool,
        argsHash: card.argsHash,
        requestedBy: card.requestedBy,
        requires: card.requires,
      },
    });
    return card;
  }

  // ------------------------------------------------------------ reads

  private async loadRaw(id: string): Promise<CardRecord | undefined> {
    if (typeof id !== "string" || id.length === 0 || id.length > 128) return undefined;
    const r = await this.opts.store.get<CardRecord>(`cards/${id}`);
    if (!r) return undefined;
    const c = ApprovalCard.safeParse(r.card);
    if (!c.success || !Array.isArray(r.approvals)) throw new ApprovalError("corrupt card record");
    // Everything the record holds comes through: the binding (F3) and the factors (F4) are what
    // the checks run on, so dropping them here would quietly turn the checks off.
    const bind: StoredBinding | undefined =
      r.bind && typeof r.bind.runId === "string" && typeof r.bind.employeeId === "string"
        ? {
            runId: r.bind.runId,
            employeeId: r.bind.employeeId,
            ...(typeof r.bind.tokenId === "string" ? { tokenId: r.bind.tokenId } : {}),
          }
        : undefined;
    const factors =
      Array.isArray(r.factors) && r.factors.every((f) => typeof f === "string")
        ? r.factors
        : undefined;
    return {
      card: c.data,
      approvals: r.approvals,
      ...(bind ? { bind } : {}),
      ...(factors ? { factors } : {}),
    };
  }

  /** Load a card, expiring it first if its time is up (must run under the lock). */
  private async loadFresh(id: string): Promise<CardRecord | undefined> {
    const r = await this.loadRaw(id);
    if (!r) return undefined;
    const live = r.card.status === "pending" || r.card.status === "approved";
    if (live && Date.parse(r.card.expiresAt) <= this.now().getTime()) {
      const card: ApprovalCard = { ...r.card, status: "expired" };
      await this.opts.store.put(`cards/${id}`, { ...r, card });
      await this.opts.audit.append({
        actor: "vaultd",
        action: "approval.expired",
        subject: id,
        data: { cardId: id, was: r.card.status },
      });
      this.notify(card);
      return { ...r, card };
    }
    return r;
  }

  async get(id: string): Promise<ApprovalCard | undefined> {
    return this.lock.run(async () => (await this.loadFresh(id))?.card);
  }

  async list(filter?: { status?: ApprovalCard["status"] }): Promise<ApprovalCard[]> {
    return this.lock.run(async () => {
      const rows = await this.opts.store.list<CardRecord>("cards/");
      const out: ApprovalCard[] = [];
      for (const { key } of rows) {
        const r = await this.loadFresh(key.slice("cards/".length));
        if (r && (!filter?.status || r.card.status === filter.status)) out.push(r.card);
      }
      return out.sort((a, b) =>
        a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1,
      );
    });
  }

  /** Expire every card whose time is up and wake its waiters. */
  async sweep(): Promise<number> {
    const before = (await this.opts.store.list<CardRecord>("cards/")).filter(
      (r) => r.value.card?.status === "pending",
    ).length;
    const after = (await this.list({ status: "pending" })).length;
    return before - after;
  }

  async wait(id: string, opts?: { signal?: AbortSignal }): Promise<ApprovalCard> {
    const card = await this.get(id);
    if (!card) throw new ApprovalError("unknown card");
    if (card.status !== "pending") return card;
    if (opts?.signal?.aborted) throw new ApprovalError("wait aborted");
    return new Promise<ApprovalCard>((resolve, reject) => {
      const set = this.waiters.get(id) ?? new Set();
      this.waiters.set(id, set);
      const schedule = this.opts.schedule ?? defaultSchedule;
      const timer = schedule(
        () => void this.get(id),
        Date.parse(card.expiresAt) - this.now().getTime() + 1,
      );
      const onAbort = (): void => {
        set.delete(done);
        timer.cancel();
        reject(new ApprovalError("wait aborted"));
      };
      const done = (c: ApprovalCard): void => {
        if (c.status === "pending") return;
        set.delete(done);
        timer.cancel();
        opts?.signal?.removeEventListener("abort", onAbort);
        resolve(c);
      };
      set.add(done);
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private notify(card: ApprovalCard): void {
    for (const fn of [...(this.waiters.get(card.id) ?? [])]) fn(card);
  }

  // ------------------------------------------------------------ decisions (console side)

  async decide(cardId: string, input: DecideInput): Promise<ApprovalCard> {
    const by = typeof input?.by === "string" ? input.by.trim() : "";
    if (!by || by.length > 128) throw new ApprovalError("decider is required");
    if (input.decision !== "approve" && input.decision !== "deny")
      throw new ApprovalError("invalid decision");
    return this.lock.run(async () => {
      const r = await this.loadFresh(cardId);
      if (!r) throw new ApprovalError("unknown card");
      const { card } = r;
      if (card.status !== "pending") throw new ApprovalError(`card is ${card.status}`);
      if (by === card.requestedBy)
        throw new ApprovalError("the requester cannot decide its own card");
      const now = this.now().toISOString();

      if (input.decision === "deny") {
        const next: ApprovalCard = { ...card, status: "denied", decidedBy: by, decidedAt: now };
        await this.save(r, next);
        await this.opts.audit.append({
          actor: by,
          action: "approval.denied",
          subject: card.id,
          data: { cardId: card.id },
        });
        this.notify(next);
        return next;
      }

      if (r.approvals.includes(by)) throw new ApprovalError("this approver has already approved");
      const stepUpNeeded =
        card.requires.stepUp ||
        card.requires.secondApprover ||
        this.opts.requireStepUpForAll === true;
      // Approvals recorded before factors were kept count as the shared passphrase: they can
      // never be the "other" factor of a second approver.
      const factors = r.approvals.map((_, i) => r.factors?.[i] ?? "passphrase:shared");
      let factor = "none";
      if (stepUpNeeded) {
        const v = await this.opts.presence.verify(by, input.stepUp);
        if (!v.ok) {
          await this.opts.audit.append({
            actor: by,
            action: "approval.refused",
            subject: card.id,
            data: { cardId: card.id, reason: `step-up ${v.reason}` },
          });
          throw new StepUpError(`step-up failed: ${v.reason}`);
        }
        // A verifier that names no factor is one secret for everybody: fail closed.
        factor = v.factor ?? "unknown:shared";
        if (card.requires.secondApprover && factors.includes(factor)) {
          await this.opts.audit.append({
            actor: by,
            action: "approval.refused",
            subject: card.id,
            data: { cardId: card.id, reason: "same credential factor", factor },
          });
          throw new ApprovalError(
            "a second approver needs a different credential: this one has already approved",
          );
        }
      }
      const approvals = [...r.approvals, by];
      const allFactors = [...factors, factor];
      const needed = card.requires.secondApprover ? 2 : 1;
      if (approvals.length < needed) {
        await this.opts.store.put(`cards/${card.id}`, {
          ...r,
          card,
          approvals,
          factors: allFactors,
        } satisfies CardRecord);
        await this.opts.audit.append({
          actor: by,
          action: "approval.partial",
          subject: card.id,
          data: { cardId: card.id, approvals: approvals.length, needed, factor },
        });
        return card;
      }
      const next: ApprovalCard = {
        ...card,
        status: "approved",
        decidedBy: approvals.join(","),
        decidedAt: now,
        // Which credential each approver used, for whoever reads the card afterwards.
        facts: {
          ...card.facts,
          "decision.factors": approvals.map((a, i) => `${a}: ${allFactors[i]}`).join("; "),
        },
      };
      await this.opts.store.put(`cards/${card.id}`, {
        ...r,
        card: next,
        approvals,
        factors: allFactors,
      } satisfies CardRecord);
      await this.opts.audit.append({
        actor: by,
        action: "approval.approved",
        subject: card.id,
        data: { cardId: card.id, approvers: approvals, factors: allFactors, stepUp: stepUpNeeded },
      });
      this.notify(next);
      return next;
    });
  }

  private async save(r: CardRecord, card: ApprovalCard): Promise<void> {
    await this.opts.store.put(`cards/${card.id}`, { ...r, card } satisfies CardRecord);
  }

  async clearTaint(runId: string, by: string, stepUp: unknown): Promise<void> {
    if (!this.opts.taint) throw new ApprovalError("taint tracking is not configured");
    await this.opts.taint.clear(runId, by, stepUp);
  }

  // ------------------------------------------------------------ redemption (gateway side)

  /**
   * Turn an approved card into a single-use receipt for this exact tool and arguments. The card
   * becomes `consumed`, so a second redeem fails. Wrong tool, wrong args, expired, pending,
   * denied or argless cards fail, and so does a caller that is not the run and employee the
   * card was requested for (`who`). The caller must consume the receipt (the gateway does).
   */
  async redeem(cardId: string, tool: string, args: unknown, who?: CardBinding): Promise<Receipt> {
    return this.lock.run(async () => {
      const r = await this.loadFresh(cardId);
      const fail = async (reason: string): Promise<never> => {
        await this.opts.audit.append({
          actor: "vaultd",
          action: "approval.redeem-refused",
          subject: String(cardId).slice(0, 128),
          data: { cardId: String(cardId).slice(0, 128), reason },
        });
        throw new ApprovalError(reason);
      };
      if (!r) return fail("unknown card");
      const { card } = r;
      if (card.status !== "approved") return fail(`card is ${card.status}`);
      if (!card.tool || !card.argsHash || !card.actionClass)
        return fail("card is not bound to a tool call");
      // A decision card's binding is its creator's own; only a card the gateway built from the
      // catalog may become a receipt, whatever tool and hash a decision card names.
      if (card.kind !== "reserved-action") return fail("card is a decision card, not a tool call");
      if (card.tool !== tool) return fail("card is for a different tool");
      // Only the run, the employee and the token the card was requested for may spend it. A caller
      // that names no identity gets nothing, so the check cannot be skipped by leaving it out. A
      // token re-minted for the same run and employee is a different token (F10): it asks again.
      const bound = bindingOf(r);
      if (!sameRunAndEmployee(bound, who)) {
        return fail("card belongs to a different run or employee");
      }
      if (!sameBinding(bound, who)) return fail("card was requested with a different token");
      let h: string;
      try {
        h = hashArgs(tool, args);
      } catch {
        return fail("arguments cannot be hashed");
      }
      if (h !== card.argsHash) return fail("card is for different arguments");
      const next: ApprovalCard = { ...card, status: "consumed" };
      await this.save(r, next);
      const receipt = await this.opts.receipts.mint({
        tool,
        args,
        actionClass: card.actionClass,
        cardId: card.id,
      });
      await this.opts.audit.append({
        actor: "vaultd",
        action: "approval.redeemed",
        subject: card.id,
        data: { cardId: card.id, receiptId: receipt.id },
      });
      return receipt;
    });
  }

  /** True when the card exists and was requested for exactly this run, employee and token. */
  async isBoundTo(cardId: string, who: CardBinding): Promise<boolean> {
    return this.lock.run(async () => {
      const r = await this.loadRaw(cardId);
      return r !== undefined && sameBinding(bindingOf(r), who);
    });
  }

  /**
   * Find a live card for the same run and exact call, so retries do not flood the inbox. With
   * `who` (the gateway always passes it) the card must also be bound to that employee and token:
   * another token's card is not this caller's card, even for the same run (F3, F10).
   */
  async findLiveForCall(
    requestedBy: string,
    tool: string,
    argsHash: string,
    who?: Omit<CardBinding, "runId">,
  ): Promise<ApprovalCard | undefined> {
    const cards = await this.list();
    for (const c of cards) {
      if (
        c.kind !== "reserved-action" ||
        c.requestedBy !== requestedBy ||
        c.tool !== tool ||
        c.argsHash !== argsHash ||
        (c.status !== "pending" && c.status !== "approved")
      )
        continue;
      // A card for the same run but another employee is not this caller's card.
      const rec = await this.loadRaw(c.id);
      if (who !== undefined && !sameBinding(rec && bindingOf(rec), { runId: requestedBy, ...who }))
        continue;
      return c;
    }
    return undefined;
  }

  // ------------------------------------------------------------ reporting

  /** Cards created in the seven days up to now, against the target of about 25 a week. */
  async weeklyCount(): Promise<{ count: number; target: number; overTarget: boolean }> {
    const since = this.now().getTime() - 7 * 24 * 60 * 60_000;
    const count = (await this.list()).filter((c) => Date.parse(c.createdAt) > since).length;
    return { count, target: WEEKLY_CARD_TARGET, overTarget: count > WEEKLY_CARD_TARGET };
  }

  /** Daily digest of pending cards, soonest expiry first. */
  async digest(): Promise<Digest> {
    const now = this.now();
    const pending = (await this.list({ status: "pending" })).sort((a, b) =>
      a.expiresAt < b.expiresAt ? -1 : 1,
    );
    const soon = pending.filter(
      (c) => Date.parse(c.expiresAt) - now.getTime() <= 24 * 60 * 60_000,
    ).length;
    const weekly = await this.weeklyCount();
    const lines = [
      `Approval digest ${now.toISOString().slice(0, 10)}: ${pending.length} pending, ${soon} expiring within 24 h.`,
      `This week: ${weekly.count} cards (target about ${weekly.target})${weekly.overTarget ? ", over target" : ""}.`,
      ...pending.map(
        (c) =>
          `- [${c.kind}${c.actionClass ? `/${c.actionClass}` : ""}] ${c.title} (expires ${c.expiresAt}, ${c.id})`,
      ),
    ];
    return {
      generatedAt: now.toISOString(),
      pending: pending.map((c) => ({
        id: c.id,
        kind: c.kind,
        title: c.title,
        expiresAt: c.expiresAt,
        ...(c.actionClass ? { actionClass: c.actionClass } : {}),
      })),
      expiringWithin24h: soon,
      weekly,
      text: lines.join("\n"),
    };
  }
}

/**
 * What the runtime side gets: the port minus anything that decides. `redeem` is gateway-internal
 * (the gateway mints and consumes receipts itself), so the facade refuses it. The object has no
 * `decide` at all, so no code path from the runtime can approve a card.
 */
export function approvalPortFacade(svc: ApprovalService): ApprovalPort {
  return {
    request: (c) => svc.request(c),
    get: (id) => svc.get(id),
    list: (f) => svc.list(f),
    wait: (id, o) => svc.wait(id, o),
    redeem: () => Promise.reject(new ApprovalError("redeem is internal to the gateway")),
  };
}

/** What the console and CLI get: deciding and taint clearing, nothing else. */
export function approvalDeciderFacade(
  svc: ApprovalService,
): ApprovalDecider & Pick<ApprovalPort, "get" | "list" | "wait"> {
  return {
    decide: (id, input) => svc.decide(id, input),
    clearTaint: (run, by, proof) => svc.clearTaint(run, by, proof),
    get: (id) => svc.get(id),
    list: (f) => svc.list(f),
    wait: (id, o) => svc.wait(id, o),
  };
}
