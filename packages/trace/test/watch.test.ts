import { describe, expect, it } from "vitest";
import type { ApprovalCard } from "@hades/schemas";
import { TraceBus } from "../src/bus";
import { CompanyWatcher, consoleApproval } from "../src/watch";
import type { TraceEvent } from "../src/events";
import type { OrgTables } from "../src/projection";
import { approvalCard, budget, busyTables, employee, run, ticket } from "./fixtures";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Bench {
  bus: TraceBus;
  watcher: CompanyWatcher;
  set(tables: OrgTables): void;
  events(): TraceEvent[];
  stop(): void;
}

function bench(initial: OrgTables = busyTables()): Bench {
  const bus = new TraceBus(":memory:");
  let tables = initial;
  const watcher = new CompanyWatcher({
    bus,
    tables: () => tables,
    now: () => new Date("2026-12-03T12:00:00.000Z"),
    metrics: () => undefined,
  });
  watcher.sync(true);
  return {
    bus,
    watcher,
    set: (next) => {
      tables = next;
    },
    events: () => bus.readAfter(0),
    stop: () => {
      watcher.stop();
      bus.close();
    },
  };
}

const budgetRows = (spent: number) => [
  budget("env_company", "company", 100, 12),
  budget("env_dev", "software-development", 60, spent),
  budget("env_old", "software-development", 40, 40, "2026-11"),
];

describe("CompanyWatcher", () => {
  it("emits nothing for the baseline the boot already described", () => {
    const b = bench();
    expect(b.events()).toEqual([]);
    b.stop();
  });

  it("turns a seat's change into one seat.status delta", () => {
    const b = bench();
    const tables = busyTables();
    // The run moves into review; the ticket itself is unchanged, so only the seat is a delta.
    b.set({ ...tables, sopRuns: [run("ticket_1", { stage: "review" })] });
    b.watcher.sync(false);
    const deltas = b.events();
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toMatchObject({
      t: "seat.status",
      seatId: "emp_dev",
      status: "reviewing",
      activity: "reviewing a handoff",
    });
    // A second identical pass must not repeat the delta.
    b.watcher.sync(false);
    expect(b.events()).toHaveLength(1);
    b.stop();
  });

  it("announces a seat hired after the baseline exactly once", () => {
    const b = bench();
    const tables = busyTables();
    // org.hr.formTeam hires into a company that is already booted: without a first status the
    // console's next connection is the only way it ever hears about the seat.
    b.set({ ...tables, employees: [...tables.employees, employee("emp_new", "qa-audit")] });
    b.watcher.sync(false);
    const deltas = b.events();
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toMatchObject({ t: "seat.status", seatId: "emp_new", status: "idle" });
    b.watcher.sync(false);
    expect(b.events()).toHaveLength(1);
    b.stop();
  });

  it("announces a new ticket once, then its assignment and state", () => {
    const b = bench();
    const tables = busyTables();
    const extra = ticket("ticket_3", "charter_1", {
      title: "Write the changelog",
      status: "open",
      stage: "plan",
    });
    b.set({ ...tables, tickets: [...tables.tickets, extra] });
    b.watcher.sync(false);
    const created = b.events();
    expect(created.map((e) => e.t)).toEqual(["ticket.created"]);
    expect(created[0]).toMatchObject({ ticket: { id: "ticket_3", state: "ready" } });

    // The same ticket, now assigned to the reviewer and started: the seat wakes up too.
    b.set({
      ...tables,
      tickets: [...tables.tickets, { ...extra, assigneeId: "emp_qa", status: "in-progress" }],
    });
    b.watcher.sync(false);
    const after = b.events().slice(created.length);
    expect(after.map((e) => e.t)).toEqual(["seat.status", "ticket.assign", "ticket.state"]);
    expect(after[0]).toMatchObject({ seatId: "emp_qa", status: "working" });
    expect(after[1]).toMatchObject({ ticketId: "ticket_3", seatId: "emp_qa" });
    expect(after[2]).toMatchObject({ ticketId: "ticket_3", state: "in_progress" });
    b.stop();
  });

  it("spends an envelope only when the budget actually grew", () => {
    const b = bench();
    b.set({ ...busyTables(), budgets: budgetRows(9.25) });
    b.watcher.sync(false);
    expect(b.events()).toHaveLength(1);
    expect(b.events()[0]).toMatchObject({
      t: "envelope.spend",
      deptId: "dev",
      dim: "llm_usd",
      amount: 0.25,
    });

    // A refund is not a spend, and the company envelope is not a department.
    b.set({ ...busyTables(), budgets: budgetRows(8) });
    b.watcher.sync(false);
    expect(b.events()).toHaveLength(1);
    b.stop();
  });

  it("reports goal progress when the goal moves", () => {
    const b = bench();
    const tables = busyTables();
    b.set({ ...tables, goals: [{ ...tables.goals[0]!, status: "completed" }] });
    b.watcher.sync(false);
    expect(b.events()).toHaveLength(1);
    expect(b.events()[0]).toMatchObject({ t: "goal.progress", goalId: "goal_1", state: "done" });
    // The same value again is not a second change.
    b.watcher.sync(false);
    expect(b.events()).toHaveLength(1);
    b.stop();
  });

  it("paints every occupied seat blocked on halt, and lifts none afterwards", () => {
    const b = bench();
    b.watcher.halt();
    const deltas = b.events();
    expect(deltas.map((e) => (e as { seatId: string }).seatId)).toEqual(["emp_dev"]);
    expect(deltas[0]).toMatchObject({
      t: "seat.status",
      status: "blocked",
      activity: "company halted",
    });

    // The tables still say the ticket is in progress; a halt outranks it.
    const tables = busyTables();
    b.set({
      ...tables,
      tickets: tables.tickets.map((t) => (t.id === "ticket_1" ? { ...t, status: "in-review" } : t)),
    });
    b.watcher.sync(false);
    // The ticket's own state is a real change; the seat it belongs to stays blocked.
    expect(b.events().map((e) => e.t)).toEqual(["seat.status", "ticket.state"]);
    expect(b.events().filter((e) => e.t === "seat.status")).toHaveLength(1);
    expect(b.watcher.isHalted()).toBe(true);
    b.stop();
  });

  it("emits approval cards created after boot, then their resolution", async () => {
    const bus = new TraceBus(":memory:");
    const cards: ApprovalCard[] = [];
    const reader = {
      list: async (filter?: { status?: string }) =>
        filter?.status ? cards.filter((c) => c.status === filter.status) : [...cards],
    };
    const watcher = new CompanyWatcher({
      bus,
      tables: () => busyTables(),
      now: () => new Date("2026-12-03T12:00:00.000Z"),
      approvals: reader,
      metrics: () => undefined,
      pollMs: 10,
    });
    const waitFor = async (t: string): Promise<TraceEvent> => {
      for (let i = 0; i < 200; i++) {
        const hit = bus.readAfter(0).find((e) => e.t === t);
        if (hit) return hit;
        await sleep(10);
      }
      throw new Error(`no ${t} event`);
    };
    try {
      watcher.start();
      await sleep(30); // let the initial listing settle

      cards.push(approvalCard());
      const created = await waitFor("approval.created");
      expect(created).toMatchObject({
        approval: { id: "card_1", kind: "money", usd: 12.5, deptId: "marketing", state: "pending" },
      });

      cards[0] = approvalCard({ status: "approved", decidedBy: "ceo" });
      const resolved = await waitFor("approval.resolved");
      expect(resolved).toMatchObject({ approvalId: "card_1", state: "approved", by: "ceo" });

      // One card, one creation, one resolution — polling must not repeat either.
      expect(bus.readAfter(0).filter((e) => e.t === "approval.created")).toHaveLength(1);
      expect(bus.readAfter(0).filter((e) => e.t === "approval.resolved")).toHaveLength(1);
    } finally {
      watcher.stop();
      bus.close();
    }
  });

  it("replays the waiting queue after a snapshot without inventing a card", async () => {
    const bus = new TraceBus(":memory:");
    const cards = [approvalCard()];
    const watcher = new CompanyWatcher({
      bus,
      tables: () => busyTables(),
      now: () => new Date("2026-12-03T12:00:00.000Z"),
      approvals: { list: async (filter) => (filter?.status ? cards : cards) },
      metrics: () => undefined,
    });
    try {
      await watcher.replayPending();
      expect(bus.readAfter(0).map((e) => e.t)).toEqual(["approval.created"]);
      // The operator writes the resolution itself; the watcher must not echo it again.
      watcher.noteResolved("card_1", "approved");
      cards.length = 0;
      await watcher.replayPending();
      expect(bus.readAfter(0)).toHaveLength(1);
    } finally {
      watcher.stop();
      bus.close();
    }
  });
});

describe("consoleApproval", () => {
  const dept = (): string => "dev";

  it("reads the money out of whichever fact the org wrote it in", () => {
    const spend = consoleApproval(approvalCard(), dept);
    expect(spend).toMatchObject({ kind: "money", usd: 12.5, deptId: "dev" });

    // A budget increase is the money a raise card commits; without it the console cannot tell the
    // card is above the delegation line.
    const raise = consoleApproval(
      approvalCard({
        kind: "budget",
        facts: { increase: "$1,200.00", department: "software-development" },
      }),
      dept,
    );
    expect(raise).toMatchObject({ kind: "money", usd: 1200, state: "pending" });
  });
});
