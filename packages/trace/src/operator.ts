/**
 * The operator channel: the four actions the console can take on a live company, and nothing else.
 *
 * Each accepted action is applied to the runtime and written through the bus, so the console sees
 * its own action arrive as data. `pause` and `speed` do not exist here on purpose: a real company
 * runs at its own pace, and HALT is the only stop.
 */
import type { ApprovalCard } from "@hades/schemas";
import type { TraceBus } from "./bus";
import { roomCentre } from "./departments";
import type { CompanyWatcher } from "./watch";

export interface OperatorDeps {
  bus: TraceBus;
  watcher: CompanyWatcher;
  /** The vault's console-facing client. Absent means the operator cannot be used. */
  decide?:
    | ((
        cardId: string,
        input: { decision: "approve" | "deny"; by: string; stepUp?: unknown },
      ) => Promise<ApprovalCard>)
    | undefined;
  killAll?: ((reason: string) => Promise<void>) | undefined;
  /** Apply the decided org cards, so an approval changes the company, not only the vault. */
  reconcile?: (() => Promise<void>) | undefined;
  approver: string;
  /** The vault passphrase, kept only while `hades trace` runs. */
  passphrase?: (() => string | undefined) | undefined;
  /** A seat's console department, for placing an effect. */
  deptOfSeat?: ((seatId: string) => string | undefined) | undefined;
  now?: () => Date;
}

export interface OperatorResult {
  status: number;
  body: Record<string, unknown>;
}

const bad = (message: string, status = 400): OperatorResult => ({
  status,
  body: { ok: false, error: message },
});

const text = (v: unknown, what: string, max = 200): string | OperatorResult => {
  if (typeof v !== "string" || v.trim().length === 0 || v.length > max) {
    return bad(`${what} must be a non-empty string`);
  }
  return v;
};

export class Operator {
  constructor(private readonly deps: OperatorDeps) {}

  /**
   * Apply one action. Unknown names (including `pause` and `speed`, which the console deliberately
   * removed) are 404, never a silent no-op.
   */
  async run(action: string, body: unknown): Promise<OperatorResult> {
    const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    switch (action) {
      case "halt":
        return this.halt();
      case "nudge":
        return this.affect(input, "nudge");
      case "comfort":
        return this.affect(input, "comfort");
      case "approval":
        return this.approval(input);
      default:
        return bad(`unknown operator action: ${action}`, 404);
    }
  }

  private async halt(): Promise<OperatorResult> {
    if (!this.deps.killAll) return bad("vaultd is not connected: cannot halt", 503);
    try {
      // No step-up: stopping everything is always permitted, and vaultd audits `kill.all`.
      await this.deps.killAll("halted from the dashboard");
    } catch (e) {
      return bad(`the runtime refused the halt: ${messageOf(e)}`, 502);
    }
    this.deps.watcher.halt();
    // Even a floor where everyone is idle gets one visible mark that the stop happened.
    const centre = roomCentre("exec");
    this.deps.bus.append({ t: "fx", kind: "alert", x: centre.x, y: centre.y, hue: 0 });
    return { status: 202, body: { ok: true, halted: true } };
  }

  private affect(input: Record<string, unknown>, kind: "nudge" | "comfort"): OperatorResult {
    const seatId = text(input.seatId, "seatId", 128);
    if (typeof seatId !== "string") return seatId;
    // An action on a seat that is not on the floor cannot be applied to the runtime, so it is not
    // accepted and echoed as if it had been.
    const dept = this.deps.deptOfSeat?.(seatId);
    if (this.deps.deptOfSeat && !dept) return bad(`no seat ${seatId} on the floor`, 404);
    if (kind === "comfort") {
      this.deps.bus.append({
        t: "seat.affect",
        seatId,
        delta: { stress: -0.18, anger: -0.08, mood: 0.12, morale: 0.08, energy: 0.06 },
        reason: "comforted from the dashboard",
        kind: "support",
      });
    } else {
      this.deps.bus.append({
        t: "seat.affect",
        seatId,
        delta: { focus: 0.08, energy: 0.04, mood: 0.03 },
        reason: "nudged from the dashboard",
        kind: "relief",
      });
      if (dept) {
        const centre = roomCentre(dept);
        this.deps.bus.append({ t: "fx", kind: "spark", x: centre.x, y: centre.y, hue: 74 });
      }
    }
    return { status: 200, body: { ok: true } };
  }

  private async approval(input: Record<string, unknown>): Promise<OperatorResult> {
    const approvalId = text(input.approvalId, "approvalId", 128);
    if (typeof approvalId !== "string") return approvalId;
    const state = input.state;
    if (state !== "approved" && state !== "denied") {
      return bad('state must be "approved" or "denied"');
    }
    if (!this.deps.decide) return bad("vaultd is not connected: cannot decide", 503);

    let stepUp: unknown;
    if (state === "approved") {
      // Approving is a presence check. The passphrase never comes from the browser; it is the one
      // `hades trace --passphrase-stdin` read when the person started the runtime.
      const passphrase = this.deps.passphrase?.();
      if (!passphrase) {
        return bad(
          "approving from the dashboard needs the vault passphrase: start `hades trace --passphrase-stdin`",
          403,
        );
      }
      stepUp = { method: "passphrase", passphrase, session: "hades-dashboard" };
    }

    let card: ApprovalCard;
    try {
      card = await this.deps.decide(approvalId, {
        decision: state === "approved" ? "approve" : "deny",
        by: this.deps.approver,
        ...(stepUp ? { stepUp } : {}),
      });
    } catch (e) {
      return bad(`the vault refused the decision: ${messageOf(e)}`, 403);
    }

    this.deps.watcher.noteResolved(card.id, card.status);
    if (card.status === "pending") {
      // A second approver is still required; there is no resolution to echo yet.
      return { status: 202, body: { ok: true, pending: true, card: card.id } };
    }
    const resolved = card.status === "consumed" ? "approved" : card.status;
    this.deps.bus.append({
      t: "approval.resolved",
      approvalId: card.id,
      state: resolved,
      by: card.decidedBy ?? this.deps.approver,
    });
    if (this.deps.reconcile) {
      try {
        await this.deps.reconcile();
      } catch (e) {
        // The decision is made; failing to apply it is a runtime problem the audit already knows.
        return {
          status: 200,
          body: { ok: true, state: resolved, applied: false, note: messageOf(e) },
        };
      }
    }
    return { status: 200, body: { ok: true, state: resolved } };
  }
}

function messageOf(e: unknown): string {
  const raw = e instanceof Error ? e.message : "unknown error";
  return raw.replace(/\s+/g, " ").slice(0, 300);
}
