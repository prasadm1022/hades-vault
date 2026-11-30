import type { ApprovalCard, Id } from "@hades/schemas";
import { OrgCards } from "./cards";
import { audit, logDecision, nowIso, type OrgDeps } from "./context";
import { DEPARTMENTS } from "./departments";
import { fail } from "./errors";
import type { Veto } from "./model";
import { oneLine, quoted } from "./text";

export const VETO_OVERRIDE_TOOL = "org.veto.override";

/**
 * Security, Legal & Compliance and QA & Audit can stop a ticket from advancing. Their veto holds
 * until the department withdraws it (for example after a fix) or the user overrides it through a
 * `veto-override` card that names who vetoed and why. Nothing else lifts a veto.
 */
export class VetoDesk {
  private readonly cards: OrgCards;

  constructor(
    private readonly deps: OrgDeps,
    cards?: OrgCards,
  ) {
    this.cards = cards ?? new OrgCards(deps);
  }

  /** `employeeId` must be a working employee of a department that has veto power. */
  async raise(input: { ticketId: Id; employeeId: Id; reason: string }): Promise<Veto> {
    const employee = this.deps.store.employees.get(input.employeeId);
    if (!employee || employee.status === "retired") {
      return fail("employee-inactive", `employee ${input.employeeId} cannot raise a veto`);
    }
    const dept = DEPARTMENTS[employee.department];
    if (!dept.hasVeto) fail("no-veto-power", `${dept.title} has no veto power`);
    const ticket = this.deps.store.tickets.require(input.ticketId);
    if (ticket.status === "done" || ticket.status === "cancelled") {
      fail("invalid-state", `ticket ${ticket.id} is ${ticket.status}; a veto would change nothing`);
    }
    const reason = oneLine(input.reason, 500);
    if (!reason) fail("invalid-input", "a veto needs a reason");
    const existing = this.activeFor(ticket.id).find((v) => v.department === employee.department);
    if (existing) return existing;
    const veto: Veto = {
      id: this.deps.ids.next("veto"),
      ticketId: ticket.id,
      department: employee.department,
      raisedBy: employee.id,
      reason,
      status: "active",
      createdAt: nowIso(this.deps),
    };
    this.deps.store.transaction(() => {
      this.deps.store.vetoes.put(veto);
      this.deps.store.tickets.put({ ...ticket, status: "blocked", updatedAt: nowIso(this.deps) });
      logDecision(this.deps, {
        kind: "veto",
        subject: ticket.id,
        summary: `${dept.title} vetoed ticket ${ticket.id}`,
        reasons: [reason],
        data: { vetoId: veto.id, by: employee.id },
      });
    });
    await audit(this.deps, "veto.raised", ticket.id, {
      vetoId: veto.id,
      department: employee.department,
    });
    return veto;
  }

  activeFor(ticketId: Id): Veto[] {
    return this.deps.store.vetoes.list({ ticketId, status: "active" });
  }

  /** Throws `vetoed` while any veto on the ticket is active. */
  assertNotVetoed(ticketId: Id): void {
    const active = this.activeFor(ticketId);
    if (active.length > 0) {
      fail(
        "vetoed",
        `ticket ${ticketId} is vetoed by ${active.map((v) => DEPARTMENTS[v.department].title).join(", ")}`,
      );
    }
  }

  /** The vetoing department lifts its own veto. This is not an override. */
  async withdraw(vetoId: Id, employeeId: Id): Promise<Veto> {
    const veto = this.deps.store.vetoes.require(vetoId);
    const employee = this.deps.store.employees.get(employeeId);
    if (!employee || employee.status === "retired" || employee.department !== veto.department) {
      fail("no-veto-power", `only ${DEPARTMENTS[veto.department].title} can withdraw its veto`);
    }
    if (veto.status !== "active") fail("invalid-state", `veto ${vetoId} is ${veto.status}`);
    const updated = this.deps.store.vetoes.put({
      ...veto,
      status: "overridden",
      resolvedAt: nowIso(this.deps),
    });
    this.afterResolved(veto.ticketId);
    await audit(this.deps, "veto.withdrawn", veto.ticketId, { vetoId, by: employeeId });
    return updated;
  }

  /** Ask the user to override. The card restates the stored veto: who, which department, why. */
  async requestOverride(vetoId: Id): Promise<ApprovalCard> {
    const veto = this.deps.store.vetoes.require(vetoId);
    if (veto.status !== "active") fail("invalid-state", `veto ${vetoId} is ${veto.status}`);
    const open = this.deps.store.cardLinks
      .list({ purpose: "veto-override", subjectId: vetoId })
      .find((l) => !l.appliedAt);
    if (open) {
      const existing = await this.deps.approvals.get(open.id);
      if (existing && existing.status === "pending") return existing;
    }
    const ticket = this.deps.store.tickets.require(veto.ticketId);
    const charter = this.deps.store.charters.require(ticket.charterId);
    const by = this.deps.store.employees.require(veto.raisedBy);
    const dept = DEPARTMENTS[veto.department];
    return this.cards.create({
      purpose: "veto-override",
      kind: "veto-override",
      subjectId: veto.id,
      tool: VETO_OVERRIDE_TOOL,
      args: { veto, ticket: { id: ticket.id, stage: ticket.stage, department: ticket.department } },
      ticketId: ticket.id,
      title: `Override ${dept.title} veto on ${quoted(ticket.title, 50)}`,
      summary:
        `${dept.title} blocked this ticket. Approve to let it advance anyway; deny to keep it blocked. ` +
        `Only you can override a veto.`,
      facts: {
        veto: veto.id,
        "vetoed by": `${by.name} (${by.roleId}, ${by.id})`,
        department: dept.title,
        reason: quoted(veto.reason, 300),
        "raised at": veto.createdAt,
        ticket: `${quoted(ticket.title, 80)} (${ticket.id})`,
        stage: ticket.stage,
        charter: `${quoted(charter.title, 80)} (${charter.id})`,
      },
      stepUp: true,
    });
  }

  async applyOverrideDecision(
    cardId: string,
  ): Promise<{ status: "pending" | "overridden" | "denied" | "expired"; veto?: Veto }> {
    const res = await this.cards.resolve(cardId, "veto-override");
    if (res.outcome === "pending") return { status: "pending" };
    const veto = this.deps.store.vetoes.require(res.link.subjectId);
    if (veto.status !== "active") fail("invalid-state", `veto ${veto.id} is ${veto.status}`);
    if (res.outcome !== "approved") {
      this.cards.markApplied(res.link, res.outcome);
      await audit(this.deps, `veto.override-${res.outcome}`, veto.ticketId, {
        vetoId: veto.id,
        cardId,
      });
      return { status: res.outcome, veto };
    }
    const ticket = this.deps.store.tickets.require(veto.ticketId);
    this.cards.assertArgs(res.link, {
      veto,
      ticket: { id: ticket.id, stage: ticket.stage, department: ticket.department },
    });
    const updated = this.deps.store.transaction(() => {
      const v = this.deps.store.vetoes.put({
        ...veto,
        status: "overridden",
        overrideCardId: cardId,
        resolvedAt: nowIso(this.deps),
      });
      this.cards.markApplied(res.link, "approved");
      logDecision(this.deps, {
        kind: "veto",
        subject: ticket.id,
        summary: `user overrode the ${DEPARTMENTS[veto.department].title} veto`,
        reasons: [
          `card ${cardId} approved by ${oneLine(res.card.decidedBy ?? "", 60)}`,
          `veto reason: ${veto.reason}`,
        ],
        data: { vetoId: veto.id },
      });
      return v;
    });
    this.afterResolved(veto.ticketId);
    await audit(this.deps, "veto.overridden", veto.ticketId, { vetoId: veto.id, cardId });
    return { status: "overridden", veto: updated };
  }

  /** A ticket blocked only by vetoes goes back to work when the last one is resolved. */
  private afterResolved(ticketId: Id): void {
    const ticket = this.deps.store.tickets.get(ticketId);
    if (!ticket || ticket.status !== "blocked" || this.activeFor(ticketId).length > 0) return;
    const hasRun = !!this.deps.store.sopRuns.get(ticketId);
    this.deps.store.tickets.put({
      ...ticket,
      status: hasRun ? "in-progress" : "open",
      updatedAt: nowIso(this.deps),
    });
  }
}
