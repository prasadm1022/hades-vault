/**
 * The commands against a real vaultd (in this process, on real unix sockets, on a real vault made
 * with the test KDF). Everything the CLI does to the company goes through vaultd's real ports; only
 * the model is scripted.
 */
import { readFileSync } from "node:fs";
import http from "node:http";
import { SqliteOrgStore } from "@hades/org";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ExitCode,
  HadesConfig,
  demoProvider,
  demoRoles,
  demoTools,
  runCli,
  type CliContext,
} from "../src";
import { removeDaemonState } from "../src/state";
import { connect } from "../src/vaultctl";
import {
  PASS,
  ctxFor,
  fakeIo,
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
  const cfg = HadesConfig.parse(JSON.parse(readFileSync(h.paths.config, "utf8")));
  d = await startInProcessDaemon(h, cfg.vaultDir);
});
afterEach(async () => {
  await d.stop();
  h.cleanup();
});

const GOAL = "Fix the lint errors in the sample project and deploy a staging build";
const person = (...secrets: string[]) => ({ interactive: true, secrets });

async function waitFor<T>(fn: () => Promise<T | undefined>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A goal typed at a terminal, returning its charter card id. */
async function giveGoal(text = GOAL): Promise<string> {
  const r = await hades(h.home, ["goal", text, "--json"], { io: { interactive: true } });
  expect(r.code).toBe(0);
  return String(r.json().result?.cardId);
}

function org<T>(fn: (s: SqliteOrgStore) => T): T {
  const s = new SqliteOrgStore(h.paths.orgDb);
  try {
    return fn(s);
  } finally {
    s.close();
  }
}

const runCtx: Partial<CliContext> = {
  makeProvider: () => demoProvider(),
  makeTools: demoTools,
  makeRoles: demoRoles,
};

describe("vault status", () => {
  it("reports the running daemon, never an endpoint secret, and exit 4 when it is gone", async () => {
    const up = await hades(h.home, ["vault", "status", "--json"]);
    expect(up.code).toBe(0);
    expect(up.json().result).toMatchObject({ running: true, pid: process.pid });
    expect(String(up.json().result?.runtime)).toMatch(/^unix:/);
    removeDaemonState(h.paths.daemonState);
    const down = await hades(h.home, ["vault", "status"]);
    expect(down.code).toBe(ExitCode.unavailable);
    expect((await hades(h.home, ["goal", GOAL])).code).toBe(ExitCode.unavailable);
    expect((await hades(h.home, ["inbox"])).code).toBe(ExitCode.unavailable);
  });
});

describe("endpoints", () => {
  it("gives a process that runs agents the runtime endpoint only", async () => {
    const agent = await connect(h.paths, { console: false });
    const person = await connect(h.paths, { console: true });
    try {
      expect(agent.console).toBeUndefined();
      expect(person.console).toBeDefined();
    } finally {
      agent.close();
      person.close();
    }
  });
});

describe("goal and inbox", () => {
  it("proposes a charter and a card; nothing starts until a person confirms it", async () => {
    const r = await hades(h.home, ["goal", GOAL], { io: { interactive: true } });
    expect(r.code).toBe(0);
    expect(r.out).toContain("is a draft");
    expect(r.out).toContain("Nothing starts until you confirm");
    org((s) => {
      expect(s.goals.list().map((g) => [g.source, g.status, g.taint.tainted])).toEqual([
        ["console", "charter-proposed", false],
      ]);
      expect(s.charters.list().map((c) => c.status)).toEqual(["draft"]);
      expect(s.tickets.list()).toEqual([]);
    });
    const inbox = await hades(h.home, ["inbox", "--json"]);
    const cards = inbox.json().result?.cards as { id: string; kind: string; status: string }[];
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: "charter", status: "pending" });
    const text = await hades(h.home, ["inbox"]);
    expect(text.out).toContain("charter");
    const one = await hades(h.home, ["inbox", cards[0]?.id as string]);
    expect(one.out).toContain("Facts (restated by the vault)");
    expect(one.out).toContain("source: console");
    expect((await hades(h.home, ["inbox", "card_nope"])).code).toBe(ExitCode.failure);
  });

  it("is always the console source, and a goal typed with no terminal is tainted", async () => {
    const r = await hades(h.home, ["goal", GOAL, "--json"], { io: { interactive: false } });
    expect(r.json().result).toMatchObject({ tainted: true });
    org((s) => {
      const g = s.goals.list()[0];
      expect(g?.source).toBe("console");
      expect(g?.taint).toEqual({ tainted: true, sources: ["cli:no-terminal"] });
    });
    const card = await d.console.get(String(r.json().result?.cardId));
    expect(card?.facts.taint).toContain("tainted");
    expect(card?.requires.stepUp).toBe(true);
    // there is no flag that names another source
    expect((await hades(h.home, ["goal", GOAL, "--source", "coding-agent"])).code).toBe(2);
  });

  it("takes charter overrides only from the person, and refuses bad ones", async () => {
    const r = await hades(
      h.home,
      ["goal", GOAL, "--priority", "1", "--budget", "12.50", "--json"],
      { io: { interactive: true } },
    );
    expect(r.json().result).toMatchObject({ priority: 1 });
    org((s) =>
      expect(s.charters.list()[0]?.budget).toEqual({
        amountMinor: "12500000",
        currency: "USD",
        scale: 6,
      }),
    );
    for (const bad of [
      ["--priority", "9"],
      ["--budget", "1e3"],
      ["--budget", "-5"],
      ["--deadline", "tomorrow"],
    ]) {
      expect((await hades(h.home, ["goal", GOAL, ...bad])).code, bad.join(" ")).toBe(2);
    }
  });
});

describe("approve and deny", () => {
  it("will not approve without a person at a terminal, and has no flag to pipe a passphrase", async () => {
    const id = await giveGoal();
    const piped = await hades(h.home, ["approve", id], {
      io: { interactive: false, secrets: [PASS], stdin: [PASS] },
    });
    expect(piped.code).toBe(ExitCode.denied);
    expect(piped.io.prompts).toEqual([]);
    expect((await hades(h.home, ["approve", id, "--passphrase-stdin"])).code).toBe(2);
    expect((await d.console.get(id))?.status).toBe("pending");
  });

  it("refuses a wrong passphrase (exit 5, card still pending, nothing echoed) and accepts the right one", async () => {
    const id = await giveGoal();
    const wrong = "not the passphrase";
    const bad = await hades(h.home, ["approve", id], { io: person(wrong) });
    expect(bad.code).toBe(ExitCode.denied);
    expect(bad.out + bad.err).not.toContain(wrong);
    expect((await d.console.get(id))?.status).toBe("pending");
    org((s) => expect(s.charters.list()[0]?.status).toBe("draft"));

    const ok = await hades(h.home, ["approve", id, "--json"], { io: person(PASS) });
    expect(ok.code).toBe(0);
    expect(ok.out + ok.err).not.toContain(PASS);
    expect(ok.io.prompts[0]).toContain("Passphrase to approve");
    expect(ok.err).toContain("Facts (restated by the vault)"); // the card was shown before the prompt
    expect(
      String(ok.json().result?.applied && JSON.stringify(ok.json().result?.applied)),
    ).toContain("active with");
    org((s) => {
      expect(s.charters.list()[0]?.status).toBe("active");
      expect(s.goals.list()[0]?.status).toBe("active");
      expect(s.tickets.list().length).toBeGreaterThan(0);
    });
    expect((await d.console.get(id))?.decidedBy).toBe("ceo");
    // a card decided once is decided
    expect((await hades(h.home, ["approve", id], { io: person(PASS) })).code).toBe(
      ExitCode.failure,
    );
  });

  it("records the decision under --by, never org", async () => {
    const id = await giveGoal();
    expect((await hades(h.home, ["approve", id, "--by", "org"], { io: person(PASS) })).code).toBe(
      2,
    );
    expect(
      (await hades(h.home, ["approve", id, "--by", "no spaces allowed"], { io: person(PASS) }))
        .code,
    ).toBe(2);
  });

  it("denies without a passphrase, even with no terminal, and the goal goes back to a draft", async () => {
    const id = await giveGoal();
    const r = await hades(h.home, ["deny", id]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("denied");
    expect((await d.console.get(id))?.status).toBe("denied");
    org((s) => {
      expect(s.charters.list()[0]?.status).toBe("cancelled");
      expect(s.goals.list()[0]?.status).toBe("draft");
      expect(s.tickets.list()).toEqual([]);
    });
  });

  it("status applies a decision made behind its back (the web console, or another terminal)", async () => {
    const id = await giveGoal();
    await d.console.decide(id, {
      decision: "approve",
      by: "ceo",
      stepUp: { method: "passphrase", passphrase: PASS },
    });
    org((s) => expect(s.charters.list()[0]?.status).toBe("draft"));
    const r = await hades(h.home, ["status", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.stringify(r.json().result?.applied)).toContain("active with");
    org((s) => expect(s.charters.list()[0]?.status).toBe("active"));
    const again = await hades(h.home, ["status"]);
    expect(again.out).toContain("charters: 1 active");
    expect(again.out).toContain("vaultd: running");
    expect(again.out).toContain("cards waiting for you: 0");
  });
});

describe("budget, kill switch, employees and teams", () => {
  it("lists, sets and raises budgets; only a person sets one; money is never a float", async () => {
    const none = await hades(h.home, ["budget"]);
    expect(none.out).toContain("No budget envelopes");
    expect((await hades(h.home, ["budget", "set", "software-development", "25"])).code).toBe(
      ExitCode.denied,
    );
    const set = await hades(h.home, ["budget", "set", "software-development", "25.50", "--json"], {
      io: { interactive: true },
    });
    expect(set.code).toBe(0);
    expect(set.json().result).toMatchObject({ allocated: "USD 25.500000" });
    const list = await hades(h.home, ["budget", "--json"]);
    expect(list.json().result?.rows).toEqual([
      {
        scope: "software-development",
        allocated: "USD 25.500000",
        spent: "USD 0.000000",
        remaining: "USD 25.500000",
      },
    ]);
    // an envelope that exists is never raised from here
    expect(
      (
        await hades(h.home, ["budget", "set", "software-development", "99"], {
          io: { interactive: true },
        })
      ).code,
    ).toBe(ExitCode.failure);
    const raise = await hades(h.home, [
      "budget",
      "raise",
      "software-development",
      "10",
      "--reason",
      "more tests",
      "--json",
    ]);
    expect(raise.code).toBe(0);
    const card = await d.console.get(String(raise.json().result?.cardId));
    expect(card?.kind).toBe("budget");
    expect(card?.status).toBe("pending");
    for (const bad of ["abc", "1e3", "-5", "0", "1.2345678", "9".repeat(20)]) {
      expect(
        (
          await hades(h.home, ["budget", "set", "software-development", bad], {
            io: { interactive: true },
          })
        ).code,
        bad,
      ).toBe(2);
    }
    expect(
      (await hades(h.home, ["budget", "set", "nowhere", "5"], { io: { interactive: true } })).code,
    ).toBe(2);
    // the set was audited through vaultd
    expect(
      d.vault.audit.list({ limit: 1000 }).some((e) => e.action === "runtime.budget.allocated"),
    ).toBe(true);
  });

  it("engages the kill switch with no proof, and resets it only for a person with the passphrase", async () => {
    const k = await hades(h.home, ["kill", "--reason", "runaway agent", "--json"]);
    expect(k.code).toBe(0);
    expect(await d.console.killState()).toMatchObject({ killed: true, reason: "runaway agent" });
    expect((await hades(h.home, ["status"])).out).toContain("ENGAGED");
    expect((await hades(h.home, ["doctor"])).out).toMatch(/\[warn\]\s+kill-switch\s+ENGAGED/);
    // no terminal: denied, no prompt
    const piped = await hades(h.home, ["kill", "reset"], { io: { secrets: [PASS] } });
    expect(piped.code).toBe(ExitCode.denied);
    expect((await d.console.killState()).killed).toBe(true);
    const wrong = await hades(h.home, ["kill", "reset"], { io: person("nope nope nope") });
    expect(wrong.code).toBe(ExitCode.denied);
    expect((await d.console.killState()).killed).toBe(true);
    const ok = await hades(h.home, ["kill", "reset"], { io: person(PASS) });
    expect(ok.code).toBe(0);
    expect(ok.out + ok.err).not.toContain(PASS);
    expect((await d.console.killState()).killed).toBe(false);
  });

  it("lists nobody before work starts, and skills, audit and doctor work with vaultd up", async () => {
    expect((await hades(h.home, ["employees"])).out).toContain("No employees yet");
    expect((await hades(h.home, ["teams"])).out).toContain("No teams yet");
    expect((await hades(h.home, ["employees", "--department", "nowhere"])).code).toBe(2);
    const skills = await hades(h.home, ["skills", "list", "--json"]);
    expect(skills.json().result).toMatchObject({ skills: [], skipped: [] });
    const doctor = await hades(h.home, ["doctor", "--json"]);
    const by = Object.fromEntries(
      (doctor.json().result?.checks as { id: string; status: string }[]).map((c) => [
        c.id,
        c.status,
      ]),
    );
    expect(by).toMatchObject({ vaultd: "ok", "kill-switch": "ok" });
  });

  it("doctor warns about a git older than the git tool's floor, and says nothing when git is current", async () => {
    const check = async (version: string | undefined) => {
      const doctor = await hades(h.home, ["doctor", "--json"], {
        ctx: { gitVersion: () => version },
      });
      const checks = doctor.json().result?.checks as {
        id: string;
        status: string;
        detail: string;
      }[];
      return checks.find((c) => c.id === "git-version");
    };
    expect(await check("2.34.1")).toMatchObject({
      status: "warn",
      detail: expect.stringContaining("2.38"),
    });
    expect(await check("1.9.0")).toMatchObject({ status: "warn" });
    expect(await check("2.38.0")).toMatchObject({ status: "ok", detail: "git 2.38.0" });
    expect(await check("2.43.0")).toMatchObject({ status: "ok" });
    expect(await check("3.0.0")).toMatchObject({ status: "ok" });
    expect(await check(undefined)).toBeUndefined();
  });
});

describe("hades run", () => {
  async function activeTicket(): Promise<string> {
    const id = await giveGoal();
    const ok = await hades(h.home, ["approve", id], { io: person(PASS) });
    expect(ok.code).toBe(0);
    return org((s) => s.tickets.list()[0]?.id as string);
  }

  it("waits for a budget instead of spending money nobody gave", async () => {
    const ticket = await activeTicket();
    const r = await hades(h.home, ["run", ticket, "--json"], { ctx: runCtx });
    expect(r.code).toBe(ExitCode.waiting);
    expect(r.json().result).toMatchObject({ status: "awaiting-budget" });
    expect(r.json().ok).toBe(false);
    const human = await hades(h.home, ["run", ticket], { ctx: runCtx });
    expect(human.out).toContain("hades budget set software-development");
  });

  it("refuses unknown tickets and a company with no work", async () => {
    expect((await hades(h.home, ["run", "tk_nope"], { ctx: runCtx })).code).toBe(ExitCode.failure);
    const id = await giveGoal();
    expect((await hades(h.home, ["run", "tk_nope"], { ctx: runCtx })).code).toBe(ExitCode.failure);
    void id;
  });

  it("runs a ticket to done, stopping on the deploy card until a person approves it", async () => {
    const ticket = await activeTicket();
    expect(
      (
        await hades(h.home, ["budget", "set", "software-development", "25"], {
          io: { interactive: true },
        })
      ).code,
    ).toBe(0);

    const running = hades(h.home, ["run", ticket, "--json"], { ctx: runCtx });
    const card = await waitFor(async () =>
      (await d.console.list({ status: "pending" })).find((c) => c.kind === "reserved-action"),
    );
    expect(card.title).toMatch(/Deploy demo-build-1 to staging/);
    expect(card.actionClass).toBe("cloud-resource");
    // the run is parked on it: it does not finish by itself
    await new Promise((r) => setTimeout(r, 30));
    org((s) => expect(s.tickets.get(ticket)?.status).not.toBe("done"));

    const approved = await hades(h.home, ["approve", card.id], { io: person(PASS) });
    expect(approved.code).toBe(0);
    const done = await running;
    expect(done.code).toBe(0);
    expect(done.json().result).toMatchObject({ status: "completed", stage: "retro" });
    expect(done.out + done.err).not.toContain(PASS);
    org((s) => {
      expect(s.tickets.get(ticket)?.status).toBe("done");
      expect(s.sopRuns.get(ticket)?.status).toBe("completed");
    });
    // and now there are people and a team to list
    const emp = await hades(h.home, ["employees", "--json"]);
    expect((emp.json().result?.employees as unknown[]).length).toBe(5);
    expect((await hades(h.home, ["teams"])).out).toContain("software-development");
    expect((await hades(h.home, ["budget"])).out).toMatch(/software-development\s+USD 25/);
    // it ran again: nothing left to do
    expect((await hades(h.home, ["run", ticket], { ctx: runCtx })).code).toBe(0);
    // every external write has a receipt, and the chain holds
    expect(d.vault.audit.verifyChain()).toMatchObject({ ok: true });
  });

  it("will not run work while the kill switch is engaged", async () => {
    const ticket = await activeTicket();
    await hades(h.home, ["budget", "set", "software-development", "25"], {
      io: { interactive: true },
    });
    await d.console.killAll("test");
    const r = await hades(h.home, ["run", ticket], { ctx: runCtx });
    expect(r.code).not.toBe(0);
    org((s) => expect(s.tickets.get(ticket)?.status).not.toBe("done"));
  });
});

describe("hades console", () => {
  function request(
    port: number,
    method: string,
    path: string,
    o: { cookie?: string; form?: Record<string, string> } = {},
  ): Promise<{ status: number; text: string; cookie?: string }> {
    const body = o.form ? new URLSearchParams(o.form).toString() : undefined;
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method,
          path,
          agent: false,
          headers: {
            ...(o.cookie ? { cookie: o.cookie } : {}),
            ...(body
              ? {
                  origin: `http://127.0.0.1:${port}`,
                  "content-type": "application/x-www-form-urlencoded",
                  "content-length": String(Buffer.byteLength(body)),
                }
              : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              text: Buffer.concat(chunks).toString("utf8"),
              cookie: String(res.headers["set-cookie"]?.[0] ?? "").split(";")[0],
            }),
          );
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  }

  it("serves the web console against vaultd and applies a decision to the company", async () => {
    const id = await giveGoal();
    const io = fakeIo();
    let stop!: () => void;
    const stopped = new Promise<void>((r) => (stop = r));
    const running = runCli(["console", "--port", "0"], ctxFor(h.home, io, { stop: () => stopped }));
    const launch = await waitFor(
      async () => /(http:\/\/127\.0\.0\.1:\d+\/launch\?key=[\w-]+)/.exec(io.stdout.join(""))?.[1],
    );
    const u = new URL(launch);
    const port = Number(u.port);

    expect((await request(port, "GET", "/")).status).toBe(401); // no session, no cards
    const login = await request(port, "GET", u.pathname + u.search);
    expect(login.status).toBe(303);
    const cookie = login.cookie as string;
    expect((await request(port, "GET", u.pathname + u.search)).status).toBe(403); // the link works once

    const inbox = await request(port, "GET", "/", { cookie });
    expect(inbox.text).toContain("Confirm charter");
    const page = await request(port, "GET", `/cards/${id}`, { cookie });
    expect(page.text).toContain("Facts, as the vault restated them");
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.text)?.[1] as string;

    // the vault checks the presence proof: a wrong passphrase leaves the card pending
    const form = { csrf, decision: "approve", method: "passphrase", by: "ceo" };
    expect(
      (
        await request(port, "POST", `/cards/${id}/decide`, {
          cookie,
          form: { ...form, secret: "wrong wrong wrong" },
        })
      ).status,
    ).toBe(403);
    expect((await d.console.get(id))?.status).toBe("pending");
    const ok = await request(port, "POST", `/cards/${id}/decide`, {
      cookie,
      form: { ...form, secret: PASS },
    });
    expect(ok.status).toBe(200);
    expect(ok.text).toContain("is now approved");
    expect(ok.text).toContain("active with"); // org applied it at once
    expect(ok.text).not.toContain(PASS);
    org((s) => expect(s.charters.list()[0]?.status).toBe("active"));
    expect((await request(port, "GET", "/budget", { cookie })).text).toContain(
      "No budget envelopes",
    );

    stop();
    expect(await running).toBe(0);
    expect(io.stdout.join("")).toContain("console stopped");
    await expect(request(port, "GET", "/")).rejects.toThrow(); // closed
  });

  it("refuses a port that is not a port, and a vaultd that is not running", async () => {
    expect((await hades(h.home, ["console", "--port", "99999"])).code).toBe(2);
    removeDaemonState(h.paths.daemonState);
    expect((await hades(h.home, ["console"])).code).toBe(ExitCode.unavailable);
  });
});
