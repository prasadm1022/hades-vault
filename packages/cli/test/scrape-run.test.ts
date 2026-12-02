/**
 * `hades run` loads the site-terms register before it starts any work: a register that is there
 * but wrong stops the run (exit 1) instead of being ignored, and a good one does not get in the
 * way of runs that scrape nothing. The refusal paths themselves are in `scrape.test.ts`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { SqliteOrgStore } from "@hades/org";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExitCode, HadesConfig, demoProvider, demoRoles, demoTools, type CliContext } from "../src";
import {
  PASS,
  hades,
  initHome,
  makeHome,
  startInProcessDaemon,
  type Daemon,
  type Home,
} from "./helpers";

let h: Home;
let d: Daemon;
beforeEach(async () => {
  h = makeHome();
  await initHome(h);
  d = await startInProcessDaemon(
    h,
    HadesConfig.parse(JSON.parse(readFileSync(h.paths.config, "utf8"))).vaultDir,
  );
});
afterEach(async () => {
  await d.stop();
  h.cleanup();
});

const ctx: Partial<CliContext> = {
  makeProvider: () => demoProvider(),
  makeTools: demoTools,
  makeRoles: demoRoles,
  makeSkills: () => [],
};

async function ticket(): Promise<string> {
  const g = await hades(h.home, ["goal", "Fix the lint errors in the sample project", "--json"], {
    io: { interactive: true },
  });
  const ok = await hades(h.home, ["approve", String(g.json().result?.cardId)], {
    io: { interactive: true, secrets: [PASS] },
  });
  expect(ok.code).toBe(0);
  const store = new SqliteOrgStore(h.paths.orgDb);
  try {
    const id = store.tickets.list()[0]?.id;
    if (!id) throw new Error("no ticket after approval");
    return id;
  } finally {
    store.close();
  }
}

describe("hades run and the site-terms register", () => {
  it("refuses to start with a register file that is wrong, and says so", async () => {
    const id = await ticket();
    writeFileSync(h.paths.siteTerms, JSON.stringify([{ host: "ok.example", verdict: "sure" }]));
    const r = await hades(h.home, ["run", id, "--json"], { ctx });
    expect(r.code).toBe(ExitCode.failure);
    expect(JSON.stringify(r.json())).toContain("site-terms file is refused");
  });

  it("a good register, or none, does not stop a run that scrapes nothing", async () => {
    const id = await ticket();
    // no budget yet, so the run stops there (7): it got past the register and into the SOP
    expect((await hades(h.home, ["run", id], { ctx })).code).toBe(ExitCode.waiting);
    writeFileSync(
      h.paths.siteTerms,
      JSON.stringify([
        {
          host: "ok.example",
          reviewer: "legal",
          reviewedAt: "2026-10-01T00:00:00.000Z",
          verdict: "allowed",
          termsUrl: "https://ok.example/terms",
        },
      ]),
    );
    expect((await hades(h.home, ["run", id], { ctx })).code).toBe(ExitCode.waiting);
  });
});
