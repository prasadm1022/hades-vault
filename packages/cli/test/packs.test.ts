/**
 * The department packs in the CLI: loaded and checked at startup, their roles and SOPs installed
 * into the company, their skills into the home in quarantine. Everything runs offline against a real
 * vaultd (in this process) and a real org store; the model is a script, so this shows the wiring and
 * says nothing about how well a model follows a pack.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteOrgStore } from "@hades/org";
import { PACKS_ROOT } from "@hades/packs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExitCode, HadesConfig, type CliContext } from "../src";
import { SOP, marketingPacksRoot, marketingProvider, openMarketingTicket } from "./pack-helpers";
import { hades, initHome, makeHome, startInProcessDaemon, type Daemon, type Home } from "./helpers";

let h: Home;
let d: Daemon;
let scratch: string;
beforeEach(async () => {
  h = makeHome();
  scratch = mkdtempSync(join(tmpdir(), "hades-packs-"));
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

function org<T>(fn: (s: SqliteOrgStore) => T): T {
  const s = new SqliteOrgStore(h.paths.orgDb);
  try {
    return fn(s);
  } finally {
    s.close();
  }
}

interface PackRow {
  id: string;
  department: string;
  roles: string[];
  sops: { id: string; schedule: string | null }[];
  skills: { name: string; level: string | null }[];
}
const packsOf = (r: { json: () => { result?: Record<string, unknown> } }): PackRow[] =>
  r.json().result?.packs as PackRow[];

describe("hades packs list", () => {
  it("lists every shipped pack with its roles, SOPs and skills, and installs nothing by looking", async () => {
    const r = await hades(h.home, ["packs", "--json"]);
    expect(r.code, r.out + r.err).toBe(0);
    const packs = packsOf(r);
    expect(packs.map((p) => p.id).sort()).toEqual(readdirSync(PACKS_ROOT).sort());
    const marketing = packs.find((p) => p.id === "marketing");
    expect(marketing).toMatchObject({ department: "marketing", roles: ["marketer"] });
    expect(marketing?.sops.map((s) => s.id).sort()).toEqual([
      "content-publish",
      "email-campaign",
      SOP,
    ]);
    // the schedule the pack declares is on its row
    expect(marketing?.sops.find((s) => s.id === SOP)?.schedule).toBe("every 6h");
    expect(marketing?.skills).toHaveLength(4);
    // nothing is installed by listing: every skill says "not in this home"
    expect(packs.every((p) => p.skills.every((s) => s.level === null))).toBe(true);
    expect(readdirSync(h.paths.skillsDir)).toEqual([]);

    const human = await hades(h.home, ["packs", "list"]);
    expect(human.out).toMatch(/pack\s+department\s+version\s+roles\s+SOPs/);
    expect(human.out).toContain("marketing");
    expect(human.out).toContain("quarantine");
  });

  it("answers from a packs directory it was given, and says plainly when there is none", async () => {
    const only = await hades(h.home, ["packs", "--json"], {
      ctx: { packsRoot: marketingPacksRoot(scratch) },
    });
    expect(packsOf(only).map((p) => p.id)).toEqual(["marketing"]);
    // a bundled hades.mjs has no packs beside it: an error that says so, not an empty list
    const none = await hades(h.home, ["packs", "--json"], {
      ctx: { packsRoot: join(scratch, "nowhere") },
    });
    expect(none.code).toBe(ExitCode.failure);
    expect(JSON.stringify(none.json().error)).toContain("no packs directory");
  });
});

describe("a scheduled marketing ticket in the CLI", () => {
  it("is staffed with the marketing role and run under the pack's SOP, with the built-in roles as fallback", async () => {
    const base: Partial<CliContext> = { packsRoot: marketingPacksRoot(scratch) };
    const ticket = await openMarketingTicket(h, base);
    expect(ticket).toMatch(/^tk_sched_social-listening-digest_/);

    const seen = { systems: [] as string[], tasks: [] as string[] };
    const ran = await hades(h.home, ["run", ticket, "--json"], {
      ctx: { ...base, makeProvider: marketingProvider(seen), makeTools: () => [] },
    });
    expect(ran.code, ran.out + ran.err).toBe(0);
    expect(ran.json().result).toMatchObject({
      status: "completed",
      stage: "retro",
      definitionId: SOP,
      packs: ["marketing"],
    });
    org((s) => {
      expect(s.tickets.get(ticket)?.status).toBe("done");
      expect(s.sopRuns.get(ticket)?.definitionId).toBe(SOP);
      // the pack's role, plus the built-in generic roles it does not provide
      expect(new Set(s.employees.list().map((e) => e.roleId))).toEqual(
        new Set(["marketer", "project-manager", "reviewer"]),
      );
    });
    // the model was told it is the Marketer in Marketing, and was handed the pack's procedure
    expect(seen.systems.some((t) => t.includes("Marketer in Marketing."))).toBe(true);
    expect(
      seen.systems.some(
        (t) => t.includes("Department procedure:") && t.includes("Use the social-listening skill"),
      ),
    ).toBe(true);

    // the pack's skills are in the home, in quarantine, and still verify
    const listed = await hades(h.home, ["packs", "--json"], { ctx: base });
    const marketing = packsOf(listed).find((p) => p.id === "marketing");
    expect(marketing?.skills.map((s) => s.level)).toEqual([
      "quarantine",
      "quarantine",
      "quarantine",
      "quarantine",
    ]);
    const skills = await hades(h.home, ["skills", "--json"]);
    expect(skills.json().result?.skipped).toEqual([]);
    expect((skills.json().result?.skills as { level: string }[]).map((s) => s.level)).toEqual([
      "quarantine",
      "quarantine",
      "quarantine",
      "quarantine",
    ]);
    // the model ran through vaultd, and the chain still holds
    expect(d.vault.audit.verifyChain()).toMatchObject({ ok: true });
  });

  it("cannot be staffed when the packs are not there, and says why", async () => {
    const ticket = await openMarketingTicket(h, { packsRoot: marketingPacksRoot(scratch) });
    const gone: Partial<CliContext> = {
      packsRoot: join(scratch, "nowhere"),
      makeProvider: marketingProvider({ systems: [], tasks: [] }),
      makeTools: () => [],
    };
    const r = await hades(h.home, ["run", ticket], { ctx: gone });
    expect(r.code).toBe(ExitCode.failure);
    // it told the person why the company has only the built-in roles, then HR said which role is missing
    expect(r.err).toContain("no packs directory beside this program");
    expect(r.err).toContain('no role template "marketer"');
    org((s) => expect(s.sopRuns.list()).toEqual([]));
  });

  it("applying a decision with a pack that fails its checks is a warning, not a refusal to decide", async () => {
    const good: Partial<CliContext> = { packsRoot: marketingPacksRoot(scratch) };
    const ticket = await openMarketingTicket(h, good);
    const ran = await hades(h.home, ["run", ticket], {
      ctx: {
        ...good,
        makeProvider: marketingProvider({ systems: [], tasks: [] }),
        makeTools: () => [],
      },
    });
    expect(ran.code, ran.err).toBe(0);

    const bad = marketingPacksRoot(mkdtempSync(join(scratch, "bad-")));
    writeFileSync(join(bad, "marketing", "roles", "stray.json"), "{}");
    // a run exists under the pack's SOP, so `status` needs the definition: it warns and carries on
    const status = await hades(h.home, ["status"], { ctx: { packsRoot: bad } });
    expect(status.code).toBe(0);
    expect(status.err).toContain("warning: a department pack is refused (unlisted-file)");
    // with --json the warning is not mixed into stderr, and the answer is still one document
    const json = await hades(h.home, ["status", "--json"], { ctx: { packsRoot: bad } });
    expect(json.err).toBe("");
    expect(json.json().ok).toBe(true);
  });
});

describe("a pack that fails the loader stops startup", () => {
  const widen = (root: string): void => {
    const file = join(root, "marketing", "roles", "marketer.json");
    const role = JSON.parse(readFileSync(file, "utf8")) as { defaultGrants: unknown[] };
    // a class the Marketing ceiling does not have
    role.defaultGrants.push({ tool: "publish.social.post", classes: ["publish", "money"] });
    writeFileSync(file, JSON.stringify(role));
  };
  const stray = (root: string): void =>
    writeFileSync(join(root, "marketing", "roles", "stray.json"), "{}");

  it.each([
    ["a grant above the department's ceiling", widen, "above-ceiling"],
    ["a file the manifest does not list", stray, "unlisted-file"],
  ] as const)("%s", async (_name, damage, code) => {
    const ticket = await openMarketingTicket(h, { packsRoot: marketingPacksRoot(scratch) });
    const badRoot = marketingPacksRoot(mkdtempSync(join(scratch, "bad-")));
    damage(badRoot);
    const bad: Partial<CliContext> = {
      packsRoot: badRoot,
      makeProvider: marketingProvider({ systems: [], tasks: [] }),
      makeTools: () => [],
    };
    const auditBefore = d.vault.audit.list({ limit: 1000 }).length;

    const run = await hades(h.home, ["run", ticket, "--json"], { ctx: bad });
    expect(run.code).toBe(ExitCode.failure);
    const message = JSON.stringify(run.json().error);
    expect(message).toContain(`a department pack is refused (${code})`);
    expect(message).toContain("Nothing was started");
    expect(run.err).toBe("");
    // nothing started: no team, no run, no skill installed, and vaultd was not asked anything
    org((s) => {
      expect(s.employees.list()).toEqual([]);
      expect(s.teams.list()).toEqual([]);
      expect(s.sopRuns.list()).toEqual([]);
    });
    expect(readdirSync(h.paths.skillsDir)).toEqual([]);
    expect(d.vault.audit.list({ limit: 1000 }).length).toBe(auditBefore);

    // the same refusal wherever the packs are read
    for (const argv of [["packs"], ["schedule", "list"]]) {
      const r = await hades(h.home, [...argv, "--json"], { ctx: { packsRoot: badRoot } });
      expect(r.code, argv.join(" ")).toBe(ExitCode.failure);
      expect(JSON.stringify(r.json().error), argv.join(" ")).toContain(
        `a department pack is refused (${code})`,
      );
    }
  });

  it("does not hide behind the built-in roles: the same ticket runs once the pack is fixed", async () => {
    const root = marketingPacksRoot(scratch);
    const ticket = await openMarketingTicket(h, { packsRoot: root });
    const ctx: Partial<CliContext> = {
      packsRoot: root,
      makeProvider: marketingProvider({ systems: [], tasks: [] }),
      makeTools: () => [],
    };
    stray(root);
    expect((await hades(h.home, ["run", ticket], { ctx })).code).toBe(ExitCode.failure);
    rmSync(join(root, "marketing", "roles", "stray.json"));
    mkdirSync(join(root, "marketing", "roles"), { recursive: true });
    const fixed = await hades(h.home, ["run", ticket], { ctx });
    expect(fixed.code, fixed.err).toBe(0);
  });
});
