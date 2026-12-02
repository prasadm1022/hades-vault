/**
 * The site-terms gate wired into the runner: a skill that declares scraping reads only hosts a
 * person reviewed. Everything is real except the model and the gateway: the real `net.fetch` tool,
 * the real agent loop built by `buildRunner`, the real `ScrapeGate` and `TermsRegister` from
 * `@hades/packs`. The audit port and the gateway are fakes that record what reached them.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScriptedProvider, createNetFetchTool, type ScriptTurn } from "@hades/runtime";
import type { AuditEntry, AuditPort, GatewayPort, ToolCall } from "@hades/schemas";
import type { VaultPorts } from "@hades/vaultd";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliError, ExitCode, demoPricing } from "../src";
import { buildRunner } from "../src/runner";
import { loadTermsRegister, openScrapeGuard, type SkillInUse } from "../src/scrape";
import { FIXED_NOW } from "./helpers";

let dir: string;
let paths: { siteTerms: string; skillsDir: string };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hades-scrape-"));
  paths = { siteTerms: join(dir, "site-terms.json"), skillsDir: join(dir, "skills") };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const TASK = "marketing.listening-digest";
const scraper: SkillInUse = {
  name: "web-scraper",
  taskTypes: [TASK],
  requires: { tools: ["web.scrape", "fs.read"] },
};
const reader: SkillInUse = {
  name: "page-reader",
  taskTypes: [TASK, "research-development.read"],
  requires: { tools: ["net.fetch"] },
};

const entry = (host: string, over: Record<string, unknown> = {}) => ({
  host,
  reviewer: "legal-reviewer",
  reviewedAt: "2026-10-01T00:00:00.000Z",
  verdict: "allowed",
  termsUrl: `https://${host}/terms`,
  notes: "",
  ...over,
});
const writeRegister = (entries: unknown[]) =>
  writeFileSync(paths.siteTerms, JSON.stringify(entries));

class Audit implements AuditPort {
  readonly entries: { action: string; subject?: string; data: Record<string, unknown> }[] = [];
  down = false;
  async append(input: {
    actor: string;
    action: string;
    subject?: string;
    data?: Record<string, unknown>;
  }): Promise<AuditEntry> {
    if (this.down) throw new Error("audit is down");
    this.entries.push({
      action: input.action,
      ...(input.subject ? { subject: input.subject } : {}),
      data: input.data ?? {},
    });
    return {} as AuditEntry;
  }
  async list(): Promise<AuditEntry[]> {
    return [];
  }
  async verify(): Promise<{ ok: true }> {
    return { ok: true };
  }
}

/** What reached the gateway; it answers every call with a page. */
class Gateway {
  readonly invokes: ToolCall[] = [];
  readonly port = {
    invoke: async (call: ToolCall) => {
      this.invokes.push(call);
      return { status: "ok" as const, content: "a page" };
    },
    authorize: async () => ({ status: "deny" as const, reason: "not used" }),
    report: async () => undefined,
  } as unknown as GatewayPort;
}

/** One run whose model calls `net.fetch` once with `args`, through `buildRunner` and the gate. */
async function fetchOnce(
  args: Record<string, unknown>,
  o: { skills?: SkillInUse[]; audit?: Audit; taskType?: string } = {},
) {
  const audit = o.audit ?? new Audit();
  const gateway = new Gateway();
  const tool = createNetFetchTool();
  const guard = await openScrapeGuard({
    paths,
    audit,
    now: () => FIXED_NOW,
    skills: () => o.skills ?? [scraper],
  });
  const steps: ScriptTurn[] = [
    {
      toolUses: [{ name: "net.fetch", input: args, id: "c1" }],
      usage: { inputTokens: 10, outputTokens: 5 },
    },
    { text: "done", usage: { inputTokens: 10, outputTokens: 5 } },
  ];
  const provider = new ScriptedProvider(steps);
  const runner = buildRunner({
    ports: { gateway: gateway.port } as unknown as VaultPorts,
    choice: { provider, model: "scripted-model", pricing: demoPricing() },
    tools: [tool],
    now: () => FIXED_NOW,
    scrapePreflight: guard,
  });
  await runner.run({
    runId: "run_1",
    employeeId: "emp_1",
    taskType: o.taskType ?? TASK,
    system: "test",
    task: "read a page",
    tools: [tool.spec],
    token: "tok_test",
  });
  const answer = JSON.stringify(provider.requests[1] ?? {});
  return { audit, gateway, answer };
}

describe("a skill that declares scraping, through the real net.fetch tool", () => {
  const url = (host: string) => ({ url: `https://${host}/page` });

  it.each([
    ["has no register entry", [], url("unknown.example"), "no-entry"],
    [
      "is forbidden",
      [entry("bad.example", { verdict: "forbidden" })],
      url("bad.example"),
      "forbidden",
    ],
    [
      "is waiting for a review",
      [entry("wait.example", { verdict: "needs-review" })],
      url("wait.example"),
      "needs-review",
    ],
    [
      "was last reviewed more than a year ago",
      [entry("old.example", { reviewedAt: "2025-01-01T00:00:00.000Z" })],
      url("old.example"),
      "stale-entry",
    ],
    [
      "was reviewed in the future",
      [entry("soon.example", { reviewedAt: "2027-06-01T00:00:00.000Z" })],
      url("soon.example"),
      "future-dated-entry",
    ],
    [
      "has no host a parser can read",
      [entry("ok.example")],
      { url: "file:///etc/passwd" },
      "invalid-host",
    ],
    ["names no URL at all", [entry("ok.example")], {}, "invalid-host"],
    [
      "hides behind userinfo",
      [entry("allowed.example")],
      { url: "https://allowed.example@other.example/" },
      "no-entry",
    ],
  ])(
    "refuses a host that %s, and never reaches the gateway",
    async (_why, register, args, reason) => {
      writeRegister(register);
      const r = await fetchOnce(args);
      expect(r.gateway.invokes).toHaveLength(0);
      expect(r.answer).toContain(`web-scraper may not scrape`);
      expect(r.answer).toContain(reason);
      // the refusal is audited, with the skill and the reason
      expect(r.audit.entries).toHaveLength(1);
      expect(r.audit.entries[0]).toMatchObject({
        action: "scrape-gate.refuse",
        data: { decision: "refuse", reason, skill: "web-scraper" },
      });
    },
  );

  it("lets a freshly reviewed, allowed host through, and audits the allow", async () => {
    writeRegister([entry("ok.example")]);
    const r = await fetchOnce({ url: "https://OK.example/page" });
    expect(r.gateway.invokes).toHaveLength(1);
    expect(r.audit.entries).toHaveLength(1);
    expect(r.audit.entries[0]).toMatchObject({
      action: "scrape-gate.allow",
      subject: "ok.example",
      data: { decision: "allow", reviewer: "legal-reviewer", skill: "web-scraper" },
    });
  });

  it("refuses when the decision cannot be audited", async () => {
    writeRegister([entry("ok.example")]);
    const audit = new Audit();
    audit.down = true;
    const r = await fetchOnce({ url: "https://ok.example/" }, { audit });
    expect(r.gateway.invokes).toHaveLength(0);
    expect(r.answer).toContain("audit-unavailable");
  });

  it("an empty register, or no file, refuses every host", async () => {
    const none = await fetchOnce({ url: "https://ok.example/" });
    expect(none.gateway.invokes).toHaveLength(0);
    writeRegister([]);
    const empty = await fetchOnce({ url: "https://ok.example/" });
    expect(empty.gateway.invokes).toHaveLength(0);
  });
});

describe("runs that do not declare scraping", () => {
  it("are left alone: no entry needed and nothing audited", async () => {
    const r = await fetchOnce({ url: "https://unknown.example/" }, { skills: [reader] });
    expect(r.gateway.invokes).toHaveLength(1);
    expect(r.audit.entries).toEqual([]);
  });

  it("a scraping skill for another task type does not apply", async () => {
    const r = await fetchOnce(
      { url: "https://unknown.example/" },
      { skills: [scraper], taskType: "research-development.read" },
    );
    expect(r.gateway.invokes).toHaveLength(1);
    expect(r.audit.entries).toEqual([]);
  });

  it("a skill for every task type (*) does apply", async () => {
    const r = await fetchOnce(
      { url: "https://unknown.example/" },
      { skills: [{ ...scraper, taskTypes: ["*"] }], taskType: "research-development.read" },
    );
    expect(r.gateway.invokes).toHaveLength(0);
  });

  it("with no skills installed, a fetch is not touched", async () => {
    const r = await fetchOnce({ url: "https://unknown.example/" }, { skills: [] });
    expect(r.gateway.invokes).toHaveLength(1);
  });
});

describe("the register file and the skills", () => {
  it("one bad entry refuses the whole file, with an error that names the problem", () => {
    writeRegister([entry("ok.example"), entry("bad.example", { verdict: "sure" })]);
    try {
      loadTermsRegister(paths.siteTerms);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(CliError);
      expect((e as CliError).exit).toBe(ExitCode.failure);
      expect((e as CliError).message).toContain("site-terms file is refused");
    }
    writeFileSync(paths.siteTerms, "{ nope");
    expect(() => loadTermsRegister(paths.siteTerms)).toThrow(/not valid JSON/);
  });

  it("fails closed when the installed skills cannot be read", async () => {
    const guard = await openScrapeGuard({
      paths,
      audit: new Audit(),
      now: () => FIXED_NOW,
      skills: () => {
        throw new Error("unreadable");
      },
    });
    const d = await guard("ok.example", {
      runId: "run_1",
      employeeId: "emp_1",
      taskType: TASK,
      tool: "net.fetch",
    });
    expect(d).toMatchObject({ deny: true });
  });

  it("reads the installed skills of the home by default, and none when there are none", async () => {
    const guard = await openScrapeGuard({ paths, audit: new Audit(), now: () => FIXED_NOW });
    const ctx = { runId: "run_1", employeeId: "emp_1", taskType: TASK, tool: "net.fetch" };
    expect(await guard("anything.example", ctx)).toEqual({ allow: true });
  });
});
