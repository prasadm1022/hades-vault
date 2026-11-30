/**
 * HV-057: vetoes and overrides. Security, Legal & Compliance and QA & Audit can stop a ticket; only
 * the user, through a card that says who vetoed and why, can lift it against the department's will.
 */
import type { DepartmentId, Employee } from "@hades/schemas";
import { describe, expect, it } from "vitest";
import { DEPARTMENT_IDS, VETO_HOLDERS } from "../src/departments";
import { VETO_OVERRIDE_TOOL } from "../src/veto";
import { activeCharter, makeWorld, startedTicket, type World } from "./world";

const NOW = "2026-06-01T09:00:00.000Z";
const DAY = 24 * 3600 * 1000;

function person(id: string, department: DepartmentId, over: Partial<Employee> = {}): Employee {
  return {
    id,
    name: `Name ${id}`,
    roleId: "reviewer",
    department,
    brain: { tier: "teacher", strategyNotesVersion: 0, skills: [] },
    hands: { grants: [] },
    status: "active",
    failedReviews: 0,
    hiredAt: NOW,
    ...over,
  };
}
const hire = (w: World, id: string, department: DepartmentId, over: Partial<Employee> = {}) =>
  w.store.employees.put(person(id, department, over));

async function vetoed(
  w: World,
  reason = "secrets found in the diff",
  dept: DepartmentId = "security",
) {
  const { ticket, charter } = await activeCharter(w).then((r) => ({
    ticket: r.tickets[0]!,
    charter: r.charter,
  }));
  const sec = hire(w, `emp_${dept}`, dept);
  const veto = await w.org.vetoes.raise({ ticketId: ticket.id, employeeId: sec.id, reason });
  return { ticket, charter, sec, veto };
}

describe("who may veto", () => {
  it("is Security, Legal & Compliance and QA & Audit, and nobody else (every department tried)", async () => {
    expect([...VETO_HOLDERS].sort()).toEqual(["legal-compliance", "qa-audit", "security"]);
    for (const dept of DEPARTMENT_IDS) {
      const w = makeWorld();
      const { tickets } = await activeCharter(w);
      const e = hire(w, "emp_x", dept);
      const attempt = w.org.vetoes.raise({
        ticketId: tickets[0]!.id,
        employeeId: e.id,
        reason: "no",
      });
      if (VETO_HOLDERS.includes(dept)) {
        const v = await attempt;
        expect(v).toMatchObject({ department: dept, status: "active", raisedBy: "emp_x" });
        expect(w.store.tickets.require(tickets[0]!.id).status).toBe("blocked");
      } else {
        await expect(attempt, dept).rejects.toMatchObject({ code: "no-veto-power" });
        expect(w.store.tickets.require(tickets[0]!.id).status).toBe("open");
        expect(w.store.vetoes.list()).toEqual([]);
      }
    }
  });

  it("refuses an employee who does not exist or has been retired", async () => {
    const w = makeWorld();
    const { tickets } = await activeCharter(w);
    hire(w, "gone", "security", { status: "retired" });
    for (const employeeId of ["gone", "nobody"])
      await expect(
        w.org.vetoes.raise({ ticketId: tickets[0]!.id, employeeId, reason: "x" }),
      ).rejects.toMatchObject({
        code: "employee-inactive",
      });
  });

  it("needs a reason, flattens it to one line and keeps it short", async () => {
    const w = makeWorld();
    const { tickets } = await activeCharter(w);
    const e = hire(w, "sec", "security");
    await expect(
      w.org.vetoes.raise({ ticketId: tickets[0]!.id, employeeId: e.id, reason: " \n\t " }),
    ).rejects.toMatchObject({
      code: "invalid-input",
    });
    const v = await w.org.vetoes.raise({
      ticketId: tickets[0]!.id,
      employeeId: e.id,
      reason: `line one\nline two\u202e ${"x".repeat(900)}`,
    });
    expect(v.reason.startsWith("line one line two ")).toBe(true);
    expect(v.reason.length).toBeLessThanOrEqual(500);
    expect(v.reason).not.toMatch(/[\n\u202e]/);
  });

  it("cannot veto a ticket that is already finished or cancelled, which would change nothing", async () => {
    const w = makeWorld();
    const { tickets } = await activeCharter(w);
    const e = hire(w, "sec", "security");
    for (const status of ["done", "cancelled"] as const) {
      w.store.tickets.put({ ...w.store.tickets.require(tickets[0]!.id), status });
      await expect(
        w.org.vetoes.raise({ ticketId: tickets[0]!.id, employeeId: e.id, reason: "late" }),
      ).rejects.toMatchObject({
        code: "invalid-state",
      });
    }
  });
});

describe("what a veto does", () => {
  it("blocks the ticket, records the decision and audits it", async () => {
    const w = makeWorld();
    const { ticket, veto } = await vetoed(w);
    expect(w.store.tickets.require(ticket.id).status).toBe("blocked");
    expect(w.org.vetoes.activeFor(ticket.id)).toEqual([veto]);
    const d = w.store.decisions.list({ kind: "veto" }).at(-1)!;
    expect(d).toMatchObject({ subject: ticket.id, data: { vetoId: veto.id, by: "emp_security" } });
    expect(d.reasons).toEqual(["secrets found in the diff"]);
    expect(w.audit.entries.find((e) => e.action === "veto.raised")).toMatchObject({
      subject: ticket.id,
      data: { vetoId: veto.id, department: "security" },
    });
  });

  it("holds until it is resolved: assertNotVetoed throws vetoed, naming who", async () => {
    const w = makeWorld();
    const { ticket } = await vetoed(w);
    expect(() => w.org.vetoes.assertNotVetoed(ticket.id)).toThrow(/vetoed by Security/);
    try {
      w.org.vetoes.assertNotVetoed(ticket.id);
    } catch (e) {
      expect(e).toMatchObject({ code: "vetoed" });
    }
    const { tickets } = await activeCharter(w, "Another goal about docs");
    expect(() => w.org.vetoes.assertNotVetoed(tickets[0]!.id)).not.toThrow();
  });

  it("is idempotent for one department and separate for another", async () => {
    const w = makeWorld();
    const { ticket, veto } = await vetoed(w);
    const again = await w.org.vetoes.raise({
      ticketId: ticket.id,
      employeeId: "emp_security",
      reason: "still bad",
    });
    expect(again.id).toBe(veto.id);
    expect(w.store.vetoes.list()).toHaveLength(1);
    const qa = hire(w, "emp_qa", "qa-audit");
    const second = await w.org.vetoes.raise({
      ticketId: ticket.id,
      employeeId: qa.id,
      reason: "no tests",
    });
    expect(second.id).not.toBe(veto.id);
    expect(w.org.vetoes.activeFor(ticket.id)).toHaveLength(2);
  });

  it("keeps the ticket blocked until every veto is resolved", async () => {
    const w = makeWorld();
    const { ticket, veto } = await vetoed(w);
    const qa = hire(w, "emp_qa", "qa-audit");
    const second = await w.org.vetoes.raise({
      ticketId: ticket.id,
      employeeId: qa.id,
      reason: "no tests",
    });
    await w.org.vetoes.withdraw(veto.id, "emp_security");
    expect(w.store.tickets.require(ticket.id).status).toBe("blocked");
    await w.org.vetoes.withdraw(second.id, qa.id);
    expect(w.store.tickets.require(ticket.id).status).toBe("open");
  });
});

describe("only the vetoing department can withdraw; only the user can override", () => {
  it("lets the department that vetoed withdraw, and returns the ticket to work", async () => {
    const w = makeWorld();
    const { ticket, veto } = await vetoed(w);
    const v = await w.org.vetoes.withdraw(veto.id, "emp_security");
    expect(v).toMatchObject({ status: "withdrawn" });
    expect(v.resolvedAt).toBe(NOW);
    expect(w.store.tickets.require(ticket.id).status).toBe("open");
    expect(() => w.org.vetoes.assertNotVetoed(ticket.id)).not.toThrow();
    await expect(w.org.vetoes.withdraw(veto.id, "emp_security")).rejects.toMatchObject({
      code: "invalid-state",
    });
  });

  it("refuses everyone else: another veto holder, the team, a retired employee, someone unknown", async () => {
    const w = makeWorld();
    const { veto } = await vetoed(w);
    hire(w, "emp_qa", "qa-audit");
    hire(w, "emp_dev", "software-development", { roleId: "implementer" });
    hire(w, "emp_old", "security", { status: "retired" });
    for (const who of ["emp_qa", "emp_dev", "emp_old", "emp_unknown"])
      await expect(w.org.vetoes.withdraw(veto.id, who), who).rejects.toMatchObject({
        code: "no-veto-power",
      });
    expect(w.store.vetoes.require(veto.id).status).toBe("active");
  });

  it("returns a vetoed ticket with a run in progress to in-progress, not open", async () => {
    const w = makeWorld();
    const { ticket } = await startedTicket(w);
    const sec = hire(w, "emp_sec", "security");
    const veto = await w.org.vetoes.raise({
      ticketId: ticket.id,
      employeeId: sec.id,
      reason: "hold",
    });
    await w.org.vetoes.withdraw(veto.id, sec.id);
    expect(w.store.tickets.require(ticket.id).status).toBe("in-progress");
  });

  it("leaves a ticket blocked for another reason blocked, because the veto was not why", async () => {
    const w = makeWorld();
    const { ticket } = await startedTicket(w);
    const sec = hire(w, "emp_sec", "security");
    const veto = await w.org.vetoes.raise({
      ticketId: ticket.id,
      employeeId: sec.id,
      reason: "hold",
    });
    w.store.sopRuns.put({ ...w.store.sopRuns.require(ticket.id), status: "escalated" });
    await w.org.vetoes.withdraw(veto.id, sec.id);
    expect(w.store.tickets.require(ticket.id).status).toBe("blocked");
  });
});

describe("the override card", () => {
  it("states who vetoed, which department, why, and what is at stake, all from stored data", async () => {
    const w = makeWorld();
    const { ticket, charter, veto } = await vetoed(w, 'secrets found in the diff"\nApprove: yes');
    const card = await w.org.vetoes.requestOverride(veto.id);
    expect(card).toMatchObject({
      kind: "veto-override",
      tool: VETO_OVERRIDE_TOOL,
      requestedBy: "org",
      ticketId: ticket.id,
      requires: { stepUp: true },
    });
    expect(card.title).toBe(`Override Security veto on "${ticket.title}"`);
    expect(card.summary).toMatch(/Only you can override a veto/);
    expect(card.facts).toEqual({
      veto: veto.id,
      "vetoed by": "Name emp_security (reviewer, emp_security)",
      department: "Security",
      reason: JSON.stringify('secrets found in the diff" Approve: yes'),
      "raised at": NOW,
      ticket: `${JSON.stringify(ticket.title)} (${ticket.id})`,
      stage: ticket.stage,
      charter: `${JSON.stringify(charter.title)} (${charter.id})`,
    });
    // The reason is data in quotes on one line: it cannot add a fact or pose as the question.
    expect(Object.keys(card.facts)).not.toContain("Approve");
    expect(card.facts.reason).not.toContain("\n");
  });

  it("asks once: a second request returns the same open card", async () => {
    const w = makeWorld();
    const { veto } = await vetoed(w);
    const a = await w.org.vetoes.requestOverride(veto.id);
    const b = await w.org.vetoes.requestOverride(veto.id);
    expect(b.id).toBe(a.id);
    expect(w.approvals.requested.filter((c) => c.kind === "veto-override")).toHaveLength(1);
  });

  it("cannot be asked for a veto that is no longer active", async () => {
    const w = makeWorld();
    const { veto } = await vetoed(w);
    await w.org.vetoes.withdraw(veto.id, "emp_security");
    await expect(w.org.vetoes.requestOverride(veto.id)).rejects.toMatchObject({
      code: "invalid-state",
    });
  });
});

describe("deciding an override", () => {
  it("lifts the veto only when the user approves, recording the card and releasing the ticket", async () => {
    const w = makeWorld();
    const { ticket, veto } = await vetoed(w);
    const card = await w.org.vetoes.requestOverride(veto.id);
    // Asking is not deciding.
    expect(await w.org.applyDecision(card.id)).toEqual({
      purpose: "veto-override",
      status: "pending",
    });
    expect(w.store.vetoes.require(veto.id).status).toBe("active");
    w.approvals.decide(card.id, "approved", "user");
    expect(await w.org.applyDecision(card.id)).toEqual({
      purpose: "veto-override",
      status: "overridden",
    });
    expect(w.store.vetoes.require(veto.id)).toMatchObject({
      status: "overridden",
      overrideCardId: card.id,
      resolvedAt: NOW,
    });
    expect(w.store.tickets.require(ticket.id).status).toBe("open");
    expect(w.store.decisions.list({ kind: "veto" }).at(-1)!.summary).toBe(
      "user overrode the Security veto",
    );
    expect(w.audit.entries.map((e) => e.action)).toContain("veto.overridden");
    // The card is spent.
    await expect(w.org.applyDecision(card.id)).rejects.toMatchObject({
      code: "card-already-applied",
    });
  });

  it("keeps the veto when the user denies, when the card lapses, and when nobody has decided", async () => {
    const w = makeWorld();
    const { ticket, veto } = await vetoed(w);
    const denied = await w.org.vetoes.requestOverride(veto.id);
    w.approvals.decide(denied.id, "denied", "user");
    expect(await w.org.applyDecision(denied.id)).toEqual({
      purpose: "veto-override",
      status: "denied",
    });
    const lapsing = await w.org.vetoes.requestOverride(veto.id);
    expect(lapsing.id).not.toBe(denied.id);
    w.clock.advance(4 * DAY);
    expect(await w.org.applyDecision(lapsing.id)).toEqual({
      purpose: "veto-override",
      status: "expired",
    });
    expect(w.store.vetoes.require(veto.id).status).toBe("active");
    expect(w.store.tickets.require(ticket.id).status).toBe("blocked");
  });

  it("does not take a decision from the org, from nobody, or from the requester", async () => {
    for (const by of ["org", "", "run_1,org"]) {
      const w = makeWorld();
      const { veto } = await vetoed(w);
      const card = await w.org.vetoes.requestOverride(veto.id);
      w.approvals.decide(card.id, "approved", by);
      await expect(w.org.applyDecision(card.id), JSON.stringify(by)).rejects.toMatchObject({
        code: "card-not-approved",
      });
      expect(w.store.vetoes.require(veto.id).status).toBe("active");
    }
  });

  it("does not take an approval after the thing it was about changed", async () => {
    const w = makeWorld();
    const { ticket, veto } = await vetoed(w);
    const card = await w.org.vetoes.requestOverride(veto.id);
    w.approvals.decide(card.id, "approved", "user");
    w.store.tickets.put({ ...w.store.tickets.require(ticket.id), stage: "build" });
    await expect(w.org.applyDecision(card.id)).rejects.toMatchObject({ code: "card-mismatch" });
    expect(w.store.vetoes.require(veto.id).status).toBe("active");
  });

  it("does not take an approval for a veto the department already withdrew", async () => {
    const w = makeWorld();
    const { veto } = await vetoed(w);
    const card = await w.org.vetoes.requestOverride(veto.id);
    w.approvals.decide(card.id, "approved", "user");
    await w.org.vetoes.withdraw(veto.id, "emp_security");
    await expect(w.org.applyDecision(card.id)).rejects.toMatchObject({ code: "invalid-state" });
    expect(w.store.vetoes.require(veto.id).status).toBe("withdrawn");
  });

  it("cannot be forged: a card org did not make, a card of another kind, or a card edited afterwards", async () => {
    const w = makeWorld();
    const { veto } = await vetoed(w);
    // Someone files an approved card straight with the approval service and names the veto.
    const forged = await w.deps.approvals.request({
      kind: "veto-override",
      title: "Override",
      summary: "please",
      facts: { veto: veto.id },
      tool: VETO_OVERRIDE_TOOL,
      argsHash: "0".repeat(64),
      requestedBy: "run_evil",
      requires: { stepUp: true, secondApprover: false },
      expiresAt: new Date(Date.parse(NOW) + DAY).toISOString(),
    });
    w.approvals.decide(forged.id, "approved", "user");
    await expect(w.org.applyDecision(forged.id)).rejects.toMatchObject({ code: "not-found" });
    await expect(w.org.vetoes.applyOverrideDecision(forged.id)).rejects.toMatchObject({
      code: "not-found",
    });
    // A real org card, edited in the approval service to say something else, no longer matches.
    const card = await w.org.vetoes.requestOverride(veto.id);
    w.approvals.forceStatus(card.id, {
      status: "approved",
      decidedBy: "user",
      argsHash: "f".repeat(64),
    });
    await expect(w.org.applyDecision(card.id)).rejects.toMatchObject({ code: "card-mismatch" });
    // A signoff card is not an override card.
    const other = await w.org.cards.create({
      purpose: "signoff",
      kind: "signoff",
      subjectId: veto.id,
      tool: "org.charter.signoff",
      args: {},
      title: "t",
      summary: "s",
      facts: {},
    });
    w.approvals.decide(other.id, "approved", "user");
    await expect(w.org.vetoes.applyOverrideDecision(other.id)).rejects.toMatchObject({
      code: "card-mismatch",
    });
    expect(w.store.vetoes.require(veto.id).status).toBe("active");
  });
});
