/**
 * `hades run --teacher`: the stages done by a coding agent's CLI behind the terms gate. The CLIs
 * are the adapters' fake fixtures (real child processes, no network, no model), found on a PATH
 * that holds nothing else, so no real `claude`, `codex` or `qodercli` can be started.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TeacherRunRecord } from "@hades/adapters";
import { DEFAULT_TERMS, TermsTable } from "@hades/learning";
import { SqliteOrgStore } from "@hades/org";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installFakeClis } from "../../adapters/test/teacher-helpers";
import { ExitCode, HadesConfig, demoRoles, demoTools, type CliContext } from "../src";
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
let scratch: string;
beforeEach(async () => {
  h = makeHome();
  scratch = mkdtempSync(join(tmpdir(), "hades-teacher-"));
  await initHome(h);
  d = await startInProcessDaemon(
    h,
    HadesConfig.parse(JSON.parse(readFileSync(h.paths.config, "utf8"))).vaultDir,
  );
});
afterEach(async () => {
  await d.stop();
  h.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

async function ticket(): Promise<string> {
  const g = await hades(h.home, ["goal", "Fix the lint errors in the sample project", "--json"], {
    io: { interactive: true },
  });
  const ok = await hades(h.home, ["approve", String(g.json().result?.cardId)], {
    io: { interactive: true, secrets: [PASS] },
  });
  expect(ok.code).toBe(0);
  const set = await hades(h.home, ["budget", "set", "software-development", "25"], {
    io: { interactive: true },
  });
  expect(set.code).toBe(0);
  const s = new SqliteOrgStore(h.paths.orgDb);
  try {
    return s.tickets.list()[0]!.id;
  } finally {
    s.close();
  }
}

/** A context whose PATH is the fake CLIs' directory only. */
function ctxWith(over: Partial<CliContext> = {}, names?: string[]): Partial<CliContext> {
  const bin = installFakeClis(scratch, names);
  return {
    env: { HADES_HOME: h.home, PATH: bin },
    makeRoles: demoRoles,
    makeTools: demoTools,
    ...over,
  };
}

const teach = (id: string, ctx: Partial<CliContext>, extra: string[] = []) =>
  hades(
    h.home,
    [
      "run",
      id,
      "--max-steps",
      "2",
      "--teacher",
      "claude-code",
      "--teacher-plan",
      "subscription",
      ...extra,
    ],
    { ctx },
  );

describe("hades run --teacher", () => {
  it("runs the stages with the CLI and records nothing for learning while no row is approved", async () => {
    const id = await ticket();
    const kept: TeacherRunRecord[] = [];
    const r = await teach(id, ctxWith({ recordTeacherRun: (rec) => void kept.push(rec) }));
    // it did run: the stage had attempts (the fake CLI's answer is not a stage report, so it escalates)
    expect(r.err).toContain("teacher claude-code (subscription) does the stages");
    expect(r.err).toMatch(/stage \w+:/);
    expect(r.err).toContain("not recorded for learning (claude-code/subscription)");
    expect(r.err).toMatch(/counsel has not approved/);
    expect(kept).toEqual([]);
    expect(r.out + r.err).not.toContain(PASS);
  });

  it("records a run only when the terms table has a counsel-approved row for that provider and plan", async () => {
    const id = await ticket();
    const kept: TeacherRunRecord[] = [];
    const terms = DEFAULT_TERMS.withApproval({
      provider: "claude-code",
      plan: "subscription",
      approvedAt: "2026-12-01T00:00:00.000Z",
      ref: "counsel-memo-2026-12",
    });
    const r = await teach(id, ctxWith({ terms, recordTeacherRun: (rec) => void kept.push(rec) }));
    expect(r.err).not.toContain("not recorded for learning");
    expect(kept.length).toBeGreaterThan(0);
    expect(kept[0]).toMatchObject({
      executor: { provider: "claude-code", plan: "subscription" },
      taskType: expect.stringContaining("software-development"),
    });
    expect(kept[0]?.output).toContain("pong");
  });

  it("an approval for one plan does not cover another", async () => {
    const id = await ticket();
    const kept: TeacherRunRecord[] = [];
    const terms = DEFAULT_TERMS.withApproval({
      provider: "claude-code",
      plan: "subscription",
      approvedAt: "2026-12-01T00:00:00.000Z",
      ref: "counsel-memo-2026-12",
    });
    const r = await hades(
      h.home,
      ["run", id, "--max-steps", "1", "--teacher", "claude-code", "--teacher-plan", "api"],
      { ctx: ctxWith({ terms, recordTeacherRun: (rec) => void kept.push(rec) }) },
    );
    expect(r.err).toContain("not recorded for learning (claude-code/api)");
    expect(kept).toEqual([]);
  });

  it("without a recorder nothing is kept even where recording is allowed", async () => {
    const id = await ticket();
    const terms = DEFAULT_TERMS.withApproval({
      provider: "claude-code",
      plan: "subscription",
      approvedAt: "2026-12-01T00:00:00.000Z",
      ref: "counsel-memo-2026-12",
    });
    const r = await teach(id, ctxWith({ terms }));
    expect(r.err).not.toContain("not recorded for learning");
    expect(r.code).not.toBe(ExitCode.usage);
  });

  it("will not start a teacher whose terms forbid running it unattended", async () => {
    const id = await ticket();
    const terms = new TermsTable([
      {
        provider: "codex",
        plan: "api",
        kind: "closed",
        automationAllowed: "no",
        distillationAllowed: "unknown",
        counselApproved: false,
        sourceUrl: "https://example.test/terms",
        asOf: "2026-11-30",
        notes: "test row",
      },
    ]);
    // no `codex` on the PATH at all: a refusal for the terms comes before anything is looked for
    const ctx = ctxWith({ terms }, ["claude"]);
    const r = await hades(
      h.home,
      ["run", id, "--teacher", "codex", "--teacher-plan", "api", "--json"],
      { ctx },
    );
    expect(r.code).toBe(ExitCode.denied);
    expect(JSON.stringify(r.json())).toContain("forbid running it unattended");
  });

  it("needs a known teacher and an explicit plan, and refuses the options without --teacher", async () => {
    const id = await ticket();
    const ctx = ctxWith();
    const bad: string[][] = [
      ["--teacher", "frobnicator", "--teacher-plan", "api"],
      ["--teacher", "claude-code"],
      ["--teacher", "claude-code", "--teacher-plan", "free"],
      ["--teacher", "claude-code", "--teacher-plan", "api", "--teacher-model", "a b; rm -rf"],
      ["--teacher-plan", "api"],
      ["--teacher-model", "some-model"],
    ];
    for (const extra of bad) {
      const r = await hades(h.home, ["run", id, ...extra, "--json"], { ctx });
      expect(r.code, extra.join(" ")).toBe(ExitCode.usage);
    }
  });
});
