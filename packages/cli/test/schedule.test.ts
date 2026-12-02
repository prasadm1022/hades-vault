/**
 * `hades schedule` against a real vaultd (in this process) and a real org store, with a fake
 * clock. The schedule is the marketing pack's own social-listening SOP ("every 6h"). Nothing here
 * starts a timer: `run-due` is what a user's cron calls.
 */
import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SqliteOrgStore, type SopDefinition } from "@hades/org";
import { PACKS_ROOT, loadPack } from "@hades/packs";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ExitCode, HadesConfig, type CliContext } from "../src";
import {
  FIXED_NOW,
  hades,
  initHome,
  makeHome,
  startInProcessDaemon,
  type Daemon,
  type Home,
} from "./helpers";

const SOP = "social-listening-digest";
let sops: SopDefinition[];
beforeAll(async () => {
  sops = (await loadPack(join(PACKS_ROOT, "marketing"))).sops;
}, 30_000);

let h: Home;
let d: Daemon | undefined;
beforeEach(async () => {
  h = makeHome();
  await initHome(h);
  d = await startInProcessDaemon(
    h,
    HadesConfig.parse(JSON.parse(readFileSync(h.paths.config, "utf8"))).vaultDir,
  );
});
afterEach(async () => {
  await d?.stop();
  h.cleanup();
});

const at = (iso: string): Partial<CliContext> => ({
  now: () => new Date(iso),
  makeSops: () => sops,
});
const base = at(FIXED_NOW.toISOString());
const person = { interactive: true };
const run = (argv: string[], ctx: Partial<CliContext> = base, io: object = {}) =>
  hades(h.home, ["schedule", ...argv, "--json"], { ctx, io });

function org<T>(fn: (s: SqliteOrgStore) => T): T {
  const s = new SqliteOrgStore(h.paths.orgDb);
  try {
    return fn(s);
  } finally {
    s.close();
  }
}

/** A charter a person already confirmed, put straight into the store: routing is not under test. */
function charter(id: string, over: Record<string, unknown> = {}): string {
  org((s) => {
    s.goals.put({
      id: `goal_${id}`,
      text: "Listen to what people say about us, every six hours",
      source: "console",
      status: "active",
      taint: { tainted: false, sources: [] },
      createdAt: FIXED_NOW.toISOString(),
    });
    s.charters.put({
      id,
      goalId: `goal_${id}`,
      title: "Social listening",
      objectives: ["A digest of mentions every six hours"],
      constraints: [],
      successCriteria: ["Every slot has a digest or a stated gap"],
      priority: 3,
      leadDepartment: "marketing",
      supportingDepartments: [],
      status: "active",
      ...over,
    } as never);
  });
  return id;
}

const tickets = () => org((s) => s.tickets.list());
const auditActions = () => d!.vault.audit.list({ limit: 1000 }).map((e) => e.action);
type Result = {
  opened: { ticketId: string; missed: number }[];
  skipped: { reason: string }[];
} & Record<string, unknown>;

describe("hades schedule list", () => {
  it("shows the marketing pack's every-6h schedule, off until a charter is bound", async () => {
    const r = await run(["list"]);
    expect(r.code).toBe(0);
    expect(r.json().result?.schedules).toEqual([
      expect.objectContaining({
        id: SOP,
        department: "marketing",
        schedule: "every 6h",
        charterId: null,
        lastSlot: null,
        due: true,
        nextSlot: "2026-11-30T18:00:00.000Z",
      }),
    ]);
    const human = await hades(h.home, ["schedule"], { ctx: base });
    expect(human.out).toContain("not enabled");
    expect(human.out).toContain("every 6h");
  });

  it("reads the packs that ship here when nothing else is given", async () => {
    const r = await hades(h.home, ["schedule", "--json"], { ctx: { now: base.now! } });
    expect(r.code, r.out).toBe(0);
    expect(JSON.stringify(r.json().result?.schedules)).toContain(SOP);
  }, 30_000);
});

describe("hades schedule enable and disable", () => {
  it("is for a person, with an active charter of the SOP's department", async () => {
    charter("ch_ok");
    charter("ch_draft", { status: "draft" });
    charter("ch_dev", { leadDepartment: "software-development" });
    const args = (c: string, sop = SOP) => ["enable", sop, "--charter", c];
    expect((await run(args("ch_ok"), base, {})).code).toBe(ExitCode.denied);
    expect((await run(args("ch_nope"), base, person)).code).toBe(ExitCode.failure);
    expect((await run(args("ch_draft"), base, person)).json().error?.message).toContain("draft");
    expect((await run(args("ch_dev"), base, person)).json().error?.message).toContain("marketing");
    expect((await run(args("ch_ok", "no-such-sop"), base, person)).code).toBe(ExitCode.usage);
    expect((await run(["enable", SOP], base, person)).code).toBe(ExitCode.usage);
    const ok = await run(args("ch_ok"), base, person);
    expect(ok.code, ok.out).toBe(0);
    expect(auditActions().some((a) => a.endsWith("schedule.enabled"))).toBe(true);
    expect((await run(["list"])).json().result?.schedules).toEqual([
      expect.objectContaining({ charterId: "ch_ok" }),
    ]);
  });

  it("disable needs no terminal, and works with vaultd gone", async () => {
    charter("ch_ok");
    await run(["enable", SOP, "--charter", "ch_ok"], base, person);
    await d!.stop();
    d = undefined;
    const r = await run(["disable", SOP]);
    expect(r.code).toBe(0);
    expect(r.json().result).toMatchObject({ wasEnabled: true, audited: false });
    expect((await run(["list"])).json().result?.schedules).toEqual([
      expect.objectContaining({ charterId: null }),
    ]);
  });
});

describe("hades schedule run-due", () => {
  it("opens nothing for a schedule nobody enabled, and says why; it is still due afterwards", async () => {
    const r = await run(["run-due"]);
    expect(r.code).toBe(0);
    expect((r.json().result as unknown as Result).skipped).toEqual([
      expect.objectContaining({ reason: "not enabled" }),
    ]);
    expect(tickets()).toEqual([]);
    expect((await run(["list"])).json().result?.schedules).toEqual([
      expect.objectContaining({ due: true, lastSlot: null }),
    ]);
  });

  it("opens one ticket for the current slot under the bound charter, once", async () => {
    charter("ch_ok");
    await run(["enable", SOP, "--charter", "ch_ok"], base, person);
    const r = await run(["run-due"]);
    expect(r.code, r.out).toBe(0);
    const res = r.json().result as unknown as Result;
    expect(res.opened).toEqual([
      expect.objectContaining({
        ticketId: "tk_sched_social-listening-digest_20261130T1200",
        missed: 0,
      }),
    ]);
    const [t, ...rest] = tickets();
    expect(rest).toEqual([]);
    expect(t).toMatchObject({
      charterId: "ch_ok",
      department: "marketing",
      taskType: "marketing.listening-digest",
      stage: "brief",
      status: "open",
    });
    expect(t?.description).toContain("2026-11-30T12:00Z to 2026-11-30T18:00Z");
    expect(auditActions().some((a) => a.endsWith("schedule.slot-opened"))).toBe(true);
    // the same slot again: nothing, and it does not even need vaultd
    await d!.stop();
    d = undefined;
    const again = await hades(h.home, ["schedule", "run-due"], { ctx: base });
    expect(again.code).toBe(0);
    expect(again.out).toContain("Nothing is due.");
    expect(tickets()).toHaveLength(1);
  });

  it("reports missed slots as a gap and does not backfill them", async () => {
    charter("ch_ok");
    await run(["enable", SOP, "--charter", "ch_ok"], base, person);
    await run(["run-due"]);
    // the timer was down for 18:00 and 00:00
    const later = at("2026-12-01T06:30:00.000Z");
    const r = await run(["run-due"], later);
    const res = r.json().result as unknown as Result;
    expect(res.opened).toEqual([
      expect.objectContaining({
        ticketId: "tk_sched_social-listening-digest_20261201T0600",
        missed: 2,
      }),
    ]);
    expect(tickets()).toHaveLength(2);
    expect(tickets().find((t) => t.id.endsWith("20261201T0600"))?.description).toContain(
      "2 earlier slot(s)",
    );
  });

  it("stops when the charter is no longer active, and after disable", async () => {
    charter("ch_ok");
    await run(["enable", SOP, "--charter", "ch_ok"], base, person);
    org((s) => s.charters.put({ ...s.charters.require("ch_ok"), status: "cancelled" }));
    const r = await run(["run-due"]);
    expect((r.json().result as unknown as Result).skipped[0]?.reason).toContain("cancelled");
    expect(tickets()).toEqual([]);
    org((s) => s.charters.put({ ...s.charters.require("ch_ok"), status: "active" }));
    await run(["disable", SOP]);
    expect(((await run(["run-due"])).json().result as unknown as Result).skipped[0]?.reason).toBe(
      "not enabled",
    );
  });

  it("needs vaultd only when something is due", async () => {
    await d!.stop();
    d = undefined;
    expect((await run(["run-due"])).code).toBe(ExitCode.unavailable);
  });

  it("refuses to run on a damaged record", async () => {
    writeFileSync(h.paths.scheduleState, "{ not json");
    const r = await run(["run-due"]);
    expect(r.code).toBe(ExitCode.failure);
    expect(r.json().error?.message).toContain("damaged");
    expect((await run(["list"])).code).toBe(ExitCode.failure);
    expect(tickets()).toEqual([]);
  });

  it("runs one at a time, and replaces a lock a dead run left behind", async () => {
    const lock = `${h.paths.scheduleState}.lock`;
    writeFileSync(lock, "999999\n");
    const busy = await run(["run-due"]);
    expect(busy.code).toBe(ExitCode.failure);
    expect(busy.json().error?.message).toContain("another");
    utimesSync(lock, new Date("2020-01-01"), new Date("2020-01-01"));
    const r = await run(["run-due"]);
    expect(r.code, r.out).toBe(0);
    // and it cleans up after itself
    expect(() => readFileSync(lock)).toThrow();
  });
});
