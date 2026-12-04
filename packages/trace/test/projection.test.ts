import { describe, expect, it } from "vitest";
import { Projection } from "../src/projection";
import { busyTables, emptyTables } from "./fixtures";

const NOW = new Date("2026-12-03T12:00:00.000Z");

describe("Projection", () => {
  it("boots a company that has never worked, with real empty collections", () => {
    const boot = new Projection(emptyTables()).boot(1_000, NOW);
    expect(boot.t).toBe("company.boot");
    expect(boot.source).toBe("vault");
    expect(boot.ts).toBe(1_000);
    expect(boot.departments).toHaveLength(13);
    expect(boot.seats).toEqual([]);
    expect(boot.goals).toEqual([]);
    expect(boot.projects).toEqual([]);
    expect(boot.tickets).toEqual([]);
    expect(boot.envelopes).toEqual([]);
    expect(boot.taskTypes).toEqual([]);
    expect(boot.daily).toEqual([]);
    // An empty wave-1 room is staffing, not a fabricated live one.
    expect(boot.departments[0]?.status).toBe("staffing");
    expect(boot.departments.every((d) => d.x >= 0 && d.y >= 0 && d.w > 0 && d.h > 0)).toBe(true);
  });

  it("projects real seats with stable ids and console department ids", () => {
    const p = new Projection(busyTables());
    const seats = p.seats();
    expect(seats.map((s) => s.id)).toEqual(["emp_dev", "emp_qa"]);
    const dev = seats.find((s) => s.id === "emp_dev");
    expect(dev).toMatchObject({
      deptId: "dev",
      status: "working",
      tier: "G2",
      brain: "own",
      currentTicketId: "ticket_1",
    });
    expect(seats.find((s) => s.id === "emp_qa")?.deptId).toBe("qa");
    expect(seats.find((s) => s.id === "emp_qa")?.brain).toBe("teacher");
    // The room is occupied, so the floor paints it live.
    const departments = p.departments();
    expect(departments.find((d) => d.id === "dev")?.status).toBe("live");
    expect(departments.find((d) => d.id === "dev")?.headSeatId).toBe("emp_dev");
    expect(departments.find((d) => d.id === "qa")?.status).toBe("live");
    expect(departments.find((d) => d.id === "finance")?.status).toBe("gated");
    expect(departments.find((d) => d.id === "sales")?.status).toBe("planned");
  });

  it("projects tickets with the same ids the deltas will use", () => {
    const p = new Projection(busyTables());
    const tickets = p.tickets();
    expect(tickets.map((t) => t.id)).toEqual(["ticket_1", "ticket_2"]);
    expect(tickets[0]).toMatchObject({
      projectId: "proj_charter_1",
      deptId: "dev",
      state: "in_progress",
      assignee: "emp_dev",
      costUsd: 0.5,
    });
    expect(tickets[1]?.state).toBe("ready");
    expect(p.projects()[0]).toMatchObject({
      id: "proj_charter_1",
      goalId: "goal_1",
      ticketIds: ["ticket_1", "ticket_2"],
    });
  });

  it("projects only the newest budget period", () => {
    const envelopes = new Projection(busyTables()).envelopes();
    expect(envelopes.map((e) => e.id).sort()).toEqual(["env_company", "env_dev"]);
    const dev = envelopes.find((e) => e.id === "env_dev");
    expect(dev).toMatchObject({ scope: "department", deptId: "dev", llmUsd: 9, capLlmUsd: 60 });
  });

  it("derives goals, task types and a daily rollup from the same rows", () => {
    const p = new Projection(busyTables());
    const goal = p.goals(NOW)[0];
    expect(goal).toMatchObject({ id: "goal_1", state: "active", progress: 0, budgetUsd: 50 });
    const types = p.taskTypes();
    expect(types.map((t) => t.id).sort()).toEqual([
      "software-development.lint-fix",
      "software-development.test",
    ]);
    expect(types.find((t) => t.id === "software-development.lint-fix")?.level).toBe(2);
    const daily = p.daily(NOW);
    // One real day of history, ending today; nothing before the first run is invented.
    expect(daily).toHaveLength(1);
    expect(daily[0]).toMatchObject({ day: "12-03", runs: 1, usd: 0.5 });
  });

  it("gives the same seat the same avatar seed on every boot", () => {
    const a = new Projection(busyTables()).seats()[0]?.avatarSeed;
    const b = new Projection(busyTables()).seats()[0]?.avatarSeed;
    expect(a).toBe(b);
    expect(a).toBeTypeOf("number");
  });
});
