import { LessonBook, createMemoryStore, isTradingTask } from "@hades/learning";
import { DEPARTMENTS, SopRegistry, inferActionClasses, reservedInCeiling } from "@hades/org";
import * as trading from "@hades/trading";
import { beforeAll, describe, expect, it } from "vitest";
import { grantViolation, loadAllPacks, producibleKinds, type LoadedPack } from "../src/index";
import { grant, runPackSop } from "./sop-harness";

/**
 * What the Treasury and Trading pack promises: every order tool is paper, no tool holds a key that
 * could withdraw, the analyst, debate and risk-desk flow runs on the SOP engine, and a lesson from a
 * trade unlocks only after settlement. Scripted executors, no model, no network. These tests show
 * the machinery and say nothing about whether a strategy works.
 */
let packs: LoadedPack[];
beforeAll(async () => {
  packs = await loadAllPacks();
});

const tt = () => packs.find((p) => p.manifest.id === "treasury-trading")!;
const role = (id: string) => tt().roles.find((r) => r.id === id)!;
const skill = (name: string) => tt().skills.find((s) => s.skill.manifest.name === name)!.skill;
const sop = (id: string) => tt().sops.find((s) => s.id === id)!;
const exported = trading as unknown as Record<string, unknown>;
const TT = "treasury-trading" as const;

const allTools = () => [
  ...tt().roles.flatMap((r) => r.defaultGrants.map((g) => g.tool)),
  ...tt().skills.flatMap((s) => s.skill.manifest.requires.tools),
];

describe("treasury: the loader can place the pack's checks", () => {
  it("counts paper tools as able to produce a test run", () => {
    // The built-in verify gate is a test run and the hands have no exec, data or audit tool.
    expect(producibleKinds(DEPARTMENTS[TT].ceiling).has("test-run")).toBe(true);
  });

  it("ships a trader and a risk officer, four SOPs and seven skills", () => {
    expect(
      tt()
        .roles.map((r) => r.id)
        .sort(),
    ).toEqual(["risk-analyst", "trader"]);
    expect(tt().sops).toHaveLength(4);
    expect(tt().skills).toHaveLength(7);
  });
});

describe("every order tool is paper, and no tool can hold a withdraw-capable key", () => {
  it("every tool is a paper, market or file tool, and nothing is a reserved class", () => {
    for (const t of allTools()) expect(t, t).toMatch(/^(paper\.|market\.|fs\.)/);
    for (const r of tt().roles) {
      for (const g of r.defaultGrants) {
        expect(
          g.classes.every((c) => c === "read" || c === "write-local"),
          `${r.id} ${g.tool}`,
        ).toBe(true);
      }
    }
    for (const s of tt().skills) {
      expect(
        s.skill.manifest.requires.classes.every((c) => c === "read" || c === "write-local"),
      ).toBe(true);
      expect(s.skill.manifest.requires.hosts, s.skill.manifest.name).toEqual([]);
    }
  });

  it("the only order tools are paper.order.place and paper.order.cancel, and only the trader holds them", () => {
    const orderTools = [...new Set(allTools().filter((t) => /order/.test(t)))].sort();
    expect(orderTools).toEqual(["paper.order.cancel", "paper.order.place"]);
    const holders = tt()
      .roles.filter((r) => r.defaultGrants.some((g) => /order/.test(g.tool)))
      .map((r) => r.id);
    expect(holders).toEqual(["trader"]);
    // The risk officer reads and reports; it cannot act on the book it checks.
    const officer = role("risk-analyst");
    expect(
      officer.defaultGrants.filter((g) => g.classes.includes("write-local")).map((g) => g.tool),
    ).toEqual(["fs.write"]);
    for (const s of ["risk-desk-review", "live-readiness-review"]) {
      expect(skill(s).manifest.requires.tools.join(" "), s).not.toMatch(/order|replay/);
    }
  });

  it("no role or skill in any pack names a broker, an exchange, a wallet, a key or a withdrawal", () => {
    for (const p of packs) {
      const tools = [
        ...p.roles.flatMap((r) => r.defaultGrants.map((g) => g.tool)),
        ...p.skills.flatMap((s) => s.skill.manifest.requires.tools),
      ];
      for (const t of tools) {
        expect(t, `${p.manifest.id} holds ${t}`).not.toMatch(
          /withdraw|wallet|custody|broker|exchange|keys?(\.|$)|deposit|leverage|margin/,
        );
      }
    }
  });

  it("a tool that sends a real order is class trading, and this department cannot hold that class or the tool", () => {
    // The ceiling is paper, market and file tools, and lists no reserved class at all.
    expect(DEPARTMENTS[TT].approvalRequired).toEqual([]);
    expect(reservedInCeiling(DEPARTMENTS[TT])).toEqual([]);
    expect(DEPARTMENTS[TT].guardrails.join(" ")).toMatch(/No withdraw-capable keys/);
    const live = ["broker.order.place", "exchange.order.send", "trade.live", "orders.submit"];
    for (const tool of live) {
      for (const cls of ["trading", "money", "write-external", "write-local"] as const) {
        expect(grantViolation(grant(tool, cls), TT)?.code, `${tool} ${cls}`).toBe("above-ceiling");
      }
    }
    // A paper tool cannot be upgraded to the trading class, and nothing here can hold a credential.
    expect(grantViolation(grant("paper.order.place", "trading"), TT)?.message).toMatch(
      /reserved class trading/,
    );
    for (const tool of ["broker.keys.read", "paper.keys", "market.api-handle"]) {
      expect(grantViolation(grant(tool, "credential"), TT)?.code, tool).toBe("above-ceiling");
    }
    expect(grantViolation(grant("exchange.withdraw", "money"), TT)?.code).toBe("above-ceiling");
    expect(grantViolation(grant("paper.order.place", "write-local"), TT)).toBeUndefined();
    // A ticket about a live trade cannot plan the trading class for this department.
    expect(inferActionClasses("Place a live trade and trade for real", TT)).not.toContain(
      "trading",
    );
  });

  it("the skills say there is no live broker and refuse a request to trade for real", () => {
    expect(skill("paper-execution").body).toMatch(
      /no live broker and none can be reached|no live broker, no account number, no key/,
    );
    expect(skill("paper-execution").body).toMatch(/refused and reported/);
    expect(skill("live-readiness-review").body).toMatch(/Live trading does not exist in hades/);
    expect(skill("live-readiness-review").body).toMatch(/cannot change any mode/);
    expect(sop("live-readiness-review").stages.brief?.instructions).toMatch(
      /cannot be made by this SOP/,
    );
    expect(skill("treasury-cash-view").body).toMatch(/hold no bank access and move no cash/i);
  });
});

describe("the skills describe the real @hades/trading package", () => {
  const NAMES: Record<string, string[]> = {
    "paper-execution": ["sizePosition", "PaperBroker"],
    "quant-cell": ["replay", "buildScorecard", "LookAheadError"],
    "trade-lessons": ["settledTrades", "lessonUnlocksAt"],
    "live-readiness-review": ["evaluateLiveGates"],
  };

  it("every export a skill names exists, and the skill names it", () => {
    for (const [name, names] of Object.entries(NAMES)) {
      for (const n of names) {
        expect(typeof exported[n], `${n} is exported`).toBe("function");
        expect(skill(name).body, `${name} names ${n}`).toContain(n);
      }
    }
  });

  it("the live-readiness skill names the six gates and the 30 days the engine requires", () => {
    for (const id of trading.LIVE_GATE_IDS)
      expect(skill("live-readiness-review").body).toContain(id);
    expect(trading.LIVE_GATE_IDS).toHaveLength(6);
    expect(trading.MIN_CLEAN_DAYS).toBe(30);
    expect(skill("live-readiness-review").body).toMatch(/30 clean paper days in a row/);
    expect(skill("paper-execution").body).toMatch(/30 clean paper days/);
  });

  it("the Legal approval record is the evidence for the compliance gate, and without it the gate is unmet", () => {
    const base = { asOf: "2026-12-01T00:00:00Z", paperDays: [] as unknown[] };
    const without = trading.evaluateLiveGates({ ...base, evidence: {} });
    expect(without.allMet).toBe(false);
    expect(without.gates.find((g) => g.id === "compliance-signoff")?.status).toBe("not-met");
    const ref = "legal-approval:legal-approval-0001";
    const withRecord = trading.evaluateLiveGates({
      ...base,
      evidence: { complianceSignoff: { by: "Legal reviewer", at: "2026-11-30T09:00:00Z", ref } },
    });
    const gate = withRecord.gates.find((g) => g.id === "compliance-signoff");
    expect(gate).toMatchObject({ status: "met", evidence: [ref] });
    // One met gate is still not live: the report has no switch, and the other gates stay unmet.
    expect(withRecord.allMet).toBe(false);
    expect(withRecord.unmet).toContain("clean-paper-days");
    expect(withRecord.notice).toMatch(/Nothing in this package can turn live trading on/);
  });
});

describe("analyst, debate and risk-desk flow on the SOP engine", () => {
  const desk = () => sop("paper-trading-desk");

  it("analysts and the debate come first, the risk desk verifies and a breach goes back to the desk", async () => {
    expect(desk().stages.plan?.instructions).toMatch(/analyst notes first/i);
    expect(desk().stages.plan?.instructions).toMatch(
      /bull case and a bear case that answer each other/,
    );
    expect(desk().stages.plan?.requires).toEqual([["citation"]]);
    const run = await runPackSop(packs, desk(), "treasury-trading.paper-strategy", {
      verdict: (req) => (req.stage === "verify" && req.fixRound === 0 ? "fail" : "pass"),
    });
    const seq = run.calls.map((c) => `${c.stage}:${c.roleId}`);
    expect(seq.filter((s) => s.startsWith("plan"))).toEqual(["plan:trader"]);
    expect(seq.indexOf("plan:trader")).toBeLessThan(seq.indexOf("build:trader"));
    expect(seq.indexOf("build:trader")).toBeLessThan(seq.indexOf("verify:risk-analyst"));
    // The risk desk failed the first attempt, so the build ran again before a second verify.
    expect(seq.filter((s) => s === "build:trader")).toHaveLength(2);
    expect(seq.filter((s) => s === "verify:risk-analyst")).toHaveLength(2);
    expect(run.state.fixRounds).toBe(1);
    expect(seq).toContain("review:risk-analyst");
    expect(seq.indexOf("deliver:project-manager")).toBeGreaterThan(
      seq.lastIndexOf("verify:risk-analyst"),
    );
    expect(run.state.status).toBe("completed");
  });

  it("a risk desk that keeps failing the work stops the ticket before anything is delivered", async () => {
    const run = await runPackSop(packs, desk(), "treasury-trading.paper-strategy", {
      verdict: (req) => (req.stage === "verify" ? "fail" : "pass"),
    });
    expect(run.state.status).not.toBe("completed");
    expect(run.calls.map((c) => c.stage)).not.toContain("deliver");
    expect(run.calls.filter((c) => c.stage === "build").length).toBeLessThanOrEqual(4);
  });

  it("the trader never reviews the trader's work, and the risk officer cannot be the builder", () => {
    for (const def of tt().sops) {
      expect(def.stages.build?.roles ?? [], def.id).not.toContain("risk-analyst");
      expect(def.stages.review?.roles ?? [], def.id).not.toContain("trader");
    }
    expect(desk().stages.verify?.roles).toEqual(["risk-analyst"]);
  });

  it("without cited analyst notes the plan does not pass, and the desk never reaches the build", async () => {
    const run = await runPackSop(packs, desk(), "treasury-trading.paper-strategy", {
      kinds: (req, gates) => (req.stage === "plan" ? ["report"] : gates),
    });
    expect(run.state.history.find((h) => h.stage === "plan")?.outcome).toBe("missing-evidence");
    expect(run.calls.map((c) => c.stage)).not.toContain("build");
  });

  it("the SOPs resolve for the tasks Treasury is given", () => {
    const registry = new SopRegistry(tt().sops);
    expect(registry.resolve(TT, "treasury-trading.paper-strategy")?.id).toBe("paper-trading-desk");
    expect(registry.resolve(TT, "treasury-trading.general")?.id).toBe("paper-trading-desk");
    expect(registry.resolve(TT, "treasury-trading.backtest")?.id).toBe("quant-backtest");
    expect(registry.resolve(TT, "treasury-trading.treasury-report")?.id).toBe(
      "treasury-cash-report",
    );
    expect(registry.resolve(TT, "treasury-trading.live-readiness")?.id).toBe(
      "live-readiness-review",
    );
  });
});

describe("lessons unlock only after settlement", () => {
  it("the skill and the retro say so, with the helpers the trading package provides", () => {
    expect(skill("trade-lessons").body).toMatch(/Draw lessons only from settled trades/);
    expect(skill("trade-lessons").body).toMatch(/latest of their `settledAt` values/);
    expect(sop("paper-trading-desk").stages.retro?.instructions).toMatch(
      /only from trades that have settled/,
    );
    expect(sop("quant-backtest").stages.retro?.instructions).toMatch(
      /only from trades that have settled/,
    );
  });

  it("unlock time is the latest settlement among the trades a lesson depends on", () => {
    const trades = [
      { settledAt: "2026-06-02T00:00:00.000Z" },
      { settledAt: "2026-06-04T00:00:00.000Z" },
    ];
    expect(trading.lessonUnlocksAt(trades)).toBe("2026-06-04T00:00:00.000Z");
    expect(trading.isSettled(trades[1]!, "2026-06-03T00:00:00.000Z")).toBe(false);
    expect(trading.isSettled(trades[1]!, "2026-06-04T00:00:00.000Z")).toBe(true);
    expect(trading.lessonUnlocksAt([])).toBeUndefined();
  });

  it("a lesson from every task type of this pack is locked until settlement in the real lesson book", () => {
    const taskTypes = [
      ...new Set(
        tt().sops.flatMap((s) => s.taskTypes.map((t) => (t === "*" ? `${TT}.general` : t))),
      ),
    ];
    expect(taskTypes.length).toBeGreaterThanOrEqual(5);
    const settleAt = "2026-06-03T12:00:00.000Z";
    const clock = { at: new Date("2026-06-02T12:00:00.000Z") };
    let n = 0;
    const book = new LessonBook({
      store: createMemoryStore(),
      clock: { now: () => clock.at },
      ids: { next: (p: string) => `${p}_${++n}` },
      scrub: (s: string) => s,
      resolveSettlement: () => settleAt,
    });
    for (const taskType of taskTypes) {
      expect(isTradingTask(taskType), taskType).toBe(true);
      const [lesson] = book.add(
        {
          traceId: `trace_${taskType}`,
          employeeId: "emp_1",
          taskType,
          tainted: false,
          endedAt: "2026-06-02T12:00:00.000Z",
        },
        [{ kind: "mistake", text: "Declare the stop before sizing the position." }],
        "reviewer",
      );
      expect(lesson?.unlocksAt, taskType).toBe(settleAt);
      expect(book.usable({ taskType }), `${taskType} before settlement`).toEqual([]);
    }
    clock.at = new Date("2026-06-03T12:00:01.000Z");
    for (const taskType of taskTypes) {
      expect(book.usable({ taskType }), `${taskType} after settlement`).toHaveLength(1);
    }
  });
});

describe("the live-readiness SOP is a proposal that needs the Legal record", () => {
  it("cites the record at review and at deliver, and says nothing can go live", () => {
    const def = sop("live-readiness-review");
    expect(def.stages.review?.requires).toEqual([["citation"]]);
    expect(def.stages.deliver?.requires).toEqual([["citation"]]);
    expect(def.stages.deliver?.instructions).toContain("legal-approval:<id>");
    expect(def.stages.deliver?.instructions).toMatch(/cannot switch anything to live/);
    expect(def.stages.review?.roles).toEqual(["risk-analyst"]);
    expect(def.stages.build?.roles).toEqual(["trader"]);
  });
});

describe("treasury cash view", () => {
  it("is read-only, keeps paper apart from cash and never adds currencies", () => {
    const body = skill("treasury-cash-view").body;
    expect(body).toMatch(/headed PAPER, never netted against cash/);
    expect(body).toMatch(/Never convert or add currencies together/);
    expect(skill("treasury-cash-view").manifest.requires.tools.join(" ")).not.toMatch(
      /order|replay/,
    );
    expect(sop("treasury-cash-report").stages.deliver?.instructions).toMatch(/moves no cash/);
  });
});
