import { describe, expect, it } from "vitest";
import * as trading from "../src/index";
import {
  LIVE_GATE_IDS,
  MIN_CLEAN_DAYS,
  PaperClock,
  evaluateLiveGates,
  renderLiveGateJson,
  renderLiveGateMarkdown,
  type GateResult,
  type LiveGateId,
  type LiveGateReport,
} from "../src/index";
import { facts } from "./helpers";

/** Plain JSON edited by tests. */
type Rec = Record<string, unknown>;

const ASOF = "2024-04-15T12:00:00Z";

/** `n` consecutive session days from 1 January 2024, clean unless `bad` says otherwise. */
function clockOf(n: number, bad: Record<number, Parameters<typeof facts>[1]> = {}): PaperClock {
  const c = new PaperClock();
  for (let i = 0; i < n; i++) {
    const day = new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10);
    c.record(facts(day, bad[i]));
  }
  return c;
}

const goodEvidence = (): Rec => ({
  requestedBy: "Alice Requester",
  complianceSignoff: {
    by: "Carol Compliance",
    role: "Head of Compliance",
    at: "2024-04-10T09:00:00Z",
    ref: "doc:compliance-memo-2024-04-10",
  },
  jurisdictionCheck: {
    jurisdiction: "DE",
    permitted: true,
    checkedBy: "Carol Compliance",
    at: "2024-04-10T09:30:00Z",
    ref: "doc:jurisdiction-DE-2024-04",
  },
  externalReview: {
    reviewer: "Rita Reviewer",
    organization: "Independent Audit GmbH",
    independent: true,
    outcome: "no-blocking-findings",
    at: "2024-04-12T16:00:00+02:00",
    ref: "doc:review-2024-04-12#sha256:abcd1234",
  },
  tradeOnlyKeys: {
    keys: [
      {
        handle: "hv-secret://broker/paper-trade-key",
        scopes: ["read", "trade"],
        withdrawEnabled: false,
      },
    ],
    declaredBy: "Dan DevOps",
    at: "2024-04-11T10:00:00Z",
    ref: "ticket:HV-777",
  },
  secondApprover: { by: "Bob Approver", at: "2024-04-14T08:00:00Z", ref: "card:approval-0042" },
});

const run = (
  over: { clock?: PaperClock; evidence?: unknown; required?: number } = {},
): LiveGateReport =>
  evaluateLiveGates({
    asOf: ASOF,
    paperDays: (over.clock ?? clockOf(30)).records(),
    evidence: "evidence" in over ? over.evidence : goodEvidence(),
    ...(over.required !== undefined ? { requiredCleanDays: over.required } : {}),
  });

const gate = (r: LiveGateReport, id: LiveGateId): GateResult => {
  const g = r.gates.find((x) => x.id === id);
  if (!g) throw new Error(`no gate ${id}`);
  return g;
};

/** The good evidence with one section replaced or changed. */
const with_ = (section: string, change: (s: Rec) => void): Rec => {
  const e = goodEvidence();
  change(e[section] as Rec);
  return e;
};

describe("the checklist", () => {
  it("reports every gate met when 30 clean days and all the evidence are in", () => {
    const r = run();
    expect(r.gates.map((g) => g.id)).toEqual([...LIVE_GATE_IDS]);
    expect(r.gates.map((g) => g.status)).toEqual(Array(6).fill("met"));
    expect(r.allMet).toBe(true);
    expect(r.unmet).toEqual([]);
    expect(r.requiredCleanDays).toBe(30);
    expect(r.paper).toMatchObject({ days: 30, cleanDays: 30, currentStreak: 30 });
  });

  it("every gate points at its evidence", () => {
    const r = run();
    const refs = (id: LiveGateId) => gate(r, id).evidence;
    expect(refs("clean-paper-days")).toEqual([
      `paper-clock:sha256:${clockOf(30).summary().digest}`,
      "paper-days:2024-01-01..2024-01-30",
    ]);
    expect(refs("compliance-signoff")).toEqual(["doc:compliance-memo-2024-04-10"]);
    expect(refs("jurisdiction-check")).toEqual(["doc:jurisdiction-DE-2024-04"]);
    expect(refs("external-review")).toEqual(["doc:review-2024-04-12#sha256:abcd1234"]);
    expect(refs("trade-only-keys")).toEqual(["ticket:HV-777"]);
    expect(refs("second-approver")).toEqual(["card:approval-0042"]);
  });

  it("with nothing at all, nothing is met and each gate says what is missing", () => {
    const r = evaluateLiveGates({ asOf: ASOF, paperDays: [] });
    expect(r.allMet).toBe(false);
    expect(r.unmet).toEqual([...LIVE_GATE_IDS]);
    expect(gate(r, "clean-paper-days").detail).toMatch(/0 consecutive clean days now/);
    for (const id of LIVE_GATE_IDS.filter((x) => x !== "clean-paper-days")) {
      expect(gate(r, id).detail, id).toMatch(/no .* was supplied/);
      expect(gate(r, id).evidence, id).toEqual([]);
    }
  });

  it("does not change what it was given", () => {
    const evidence = goodEvidence();
    const copy = JSON.stringify(evidence);
    const days = clockOf(30).records();
    const daysCopy = JSON.stringify(days);
    evaluateLiveGates({ asOf: ASOF, paperDays: days, evidence });
    expect(JSON.stringify(evidence)).toBe(copy);
    expect(JSON.stringify(days)).toBe(daysCopy);
  });
});

describe("30 clean days", () => {
  it("29 clean days are not enough", () => {
    const g = gate(run({ clock: clockOf(29) }), "clean-paper-days");
    expect(g.status).toBe("not-met");
    expect(g.detail).toMatch(/29 consecutive clean days now/);
  });

  it("clean days must be in a row: one bad day in the middle starts the count again", () => {
    // 30 days, day 15 not clean: 29 clean days in total but only 15 since the bad one
    const r = run({ clock: clockOf(30, { 14: { killEvents: 1 } }) });
    const g = gate(r, "clean-paper-days");
    expect(g.status).toBe("not-met");
    expect(g.detail).toMatch(
      /15 consecutive clean days now \(longest 15\); 29 clean and 1 not clean of 30/,
    );
    expect(r.allMet).toBe(false);
  });

  it("a bad day long ago does not matter once 30 clean days have followed it", () => {
    const r = run({ clock: clockOf(31, { 0: { dataGaps: 1 } }) });
    expect(gate(r, "clean-paper-days").status).toBe("met");
    expect(r.paper).toMatchObject({
      days: 31,
      cleanDays: 30,
      currentStreak: 30,
      streakStart: "2024-01-02",
    });
  });

  it("each way of breaking a day counts against the streak", () => {
    for (const bad of [
      { riskGateBypasses: 1 },
      { dataGaps: 1 },
      { killEvents: 1 },
      { reconciled: false },
    ]) {
      const r = run({ clock: clockOf(31, { 30: bad }) });
      expect(gate(r, "clean-paper-days").status, JSON.stringify(bad)).toBe("not-met");
    }
  });

  it("can be made stricter, never weaker", () => {
    expect(MIN_CLEAN_DAYS).toBe(30);
    expect(gate(run({ clock: clockOf(30), required: 45 }), "clean-paper-days").status).toBe(
      "not-met",
    );
    expect(gate(run({ clock: clockOf(45), required: 45 }), "clean-paper-days").status).toBe("met");
    for (const required of [0, 1, 29, -30, 30.5, Number.NaN, 100_001]) {
      expect(() => run({ required }), String(required)).toThrow(RangeError);
    }
  });

  it("re-checks every record: a flag typed over an unclean day is caught", () => {
    const records = JSON.parse(
      JSON.stringify(clockOf(30, { 9: { reconciled: false } }).records()),
    ) as Rec[];
    const bad = records[9] as Rec;
    expect(bad["clean"]).toBe(false);
    bad["clean"] = true;
    bad["failures"] = [];
    const r = evaluateLiveGates({ asOf: ASOF, paperDays: records, evidence: goodEvidence() });
    const g = gate(r, "clean-paper-days");
    expect(g.status).toBe("not-met");
    expect(g.detail).toMatch(/1 day record\(s\) do not match their own facts/);
    expect(r.paper.days).toBe(29); // the record that fails its own check is not counted
  });

  it("re-checks the facts too: an edited fact without a new digest is caught", () => {
    const records = JSON.parse(
      JSON.stringify(clockOf(30, { 9: { killEvents: 1 } }).records()),
    ) as Rec[];
    ((records[9] as Rec)["facts"] as Rec)["killEvents"] = 0;
    expect(
      gate(
        evaluateLiveGates({ asOf: ASOF, paperDays: records, evidence: goodEvidence() }),
        "clean-paper-days",
      ).status,
    ).toBe("not-met");
  });

  it("refuses days out of order or repeated, whole", () => {
    const records = [...clockOf(30).records()];
    const reversed = evaluateLiveGates({
      asOf: ASOF,
      paperDays: [...records].reverse(),
      evidence: goodEvidence(),
    });
    expect(gate(reversed, "clean-paper-days")).toMatchObject({ status: "not-met" });
    expect(gate(reversed, "clean-paper-days").detail).toMatch(/out of order or repeat/);
    const repeated = evaluateLiveGates({
      asOf: ASOF,
      paperDays: [...records, records[29]],
      evidence: goodEvidence(),
    });
    expect(gate(repeated, "clean-paper-days").status).toBe("not-met");
    const junk = evaluateLiveGates({
      asOf: ASOF,
      paperDays: [...records.slice(0, 29), "clean", null, 7],
    });
    expect(gate(junk, "clean-paper-days").detail).toMatch(/3 day record\(s\)/);
  });
});

describe("the human gates", () => {
  const status = (evidence: unknown, id: LiveGateId) => gate(run({ evidence }), id);

  it("each one is unmet without its evidence, and the rest are unaffected", () => {
    const pairs: [string, LiveGateId][] = [
      ["complianceSignoff", "compliance-signoff"],
      ["jurisdictionCheck", "jurisdiction-check"],
      ["externalReview", "external-review"],
      ["tradeOnlyKeys", "trade-only-keys"],
      ["secondApprover", "second-approver"],
    ];
    for (const [section, id] of pairs) {
      const e = goodEvidence();
      delete e[section];
      const r = run({ evidence: e });
      expect(r.unmet, section).toEqual([id]);
      expect(gate(r, id).detail).toMatch(/no .* was supplied/);
    }
  });

  it("a jurisdiction where trading is not permitted fails, even with a reference", () => {
    const g = status(
      with_("jurisdictionCheck", (s) => (s["permitted"] = false)),
      "jurisdiction-check",
    );
    expect(g).toMatchObject({ status: "not-met", evidence: ["doc:jurisdiction-DE-2024-04"] });
    expect(g.detail).toMatch(/not permitted in DE/);
  });

  it("an external review must be independent and free of blocking findings", () => {
    expect(
      status(
        with_("externalReview", (s) => (s["independent"] = false)),
        "external-review",
      ).detail,
    ).toMatch(/not independent/);
    expect(
      status(
        with_("externalReview", (s) => (s["outcome"] = "blocking-findings")),
        "external-review",
      ).detail,
    ).toMatch(/blocking findings/);
  });

  it("keys are trade-only only if they cannot withdraw and carry no other scope", () => {
    const bad = (key: Rec) =>
      status(
        with_("tradeOnlyKeys", (s) => ((s["keys"] as Rec[])[0] = key)),
        "trade-only-keys",
      );
    const handle = "hv-secret://broker/k";
    expect(bad({ handle, scopes: ["trade"], withdrawEnabled: false }).status).toBe("met");
    expect(bad({ handle, scopes: ["trade"], withdrawEnabled: true }).status).toBe("not-met");
    expect(
      bad({ handle, scopes: ["read", "trade", "withdraw"], withdrawEnabled: false }).status,
    ).toBe("not-met");
    expect(bad({ handle, scopes: ["trade", "transfer"], withdrawEnabled: false }).status).toBe(
      "not-met",
    );
    expect(bad({ handle, scopes: ["trade", "margin-admin"], withdrawEnabled: false }).status).toBe(
      "not-met",
    );
    expect(bad({ handle, scopes: ["read"], withdrawEnabled: false }).status).toBe("not-met"); // cannot trade
    expect(bad({ handle, scopes: ["TRADE"], withdrawEnabled: false }).status).toBe("not-met"); // unknown scope
    expect(bad({ handle, scopes: ["read", "trade"], withdrawEnabled: false }).detail).toMatch(
      /1 key handle/,
    );
    expect(
      status(
        with_("tradeOnlyKeys", (s) => (s["keys"] = [])),
        "trade-only-keys",
      ).detail,
    ).toMatch(/No keys are declared/);
  });

  it("one key that can do more spoils the declaration, however many are fine", () => {
    const g = status(
      with_("tradeOnlyKeys", (s) => {
        s["keys"] = [
          { handle: "hv-secret://broker/a", scopes: ["trade"], withdrawEnabled: false },
          { handle: "hv-secret://broker/b", scopes: ["trade"], withdrawEnabled: true },
        ];
      }),
      "trade-only-keys",
    );
    expect(g.status).toBe("not-met");
    expect(g.detail).toMatch(/1 of 2 declared key/);
  });

  it("keys are vault handles: a secret value is not a valid declaration", () => {
    // Assembled at run time so no token-shaped literal sits in the source.
    const fake = ["sk", "live", "0123456789abcdef"].join("_");
    const g = status(
      with_(
        "tradeOnlyKeys",
        (s) =>
          ((s["keys"] as Rec[])[0] = { handle: fake, scopes: ["trade"], withdrawEnabled: false }),
      ),
      "trade-only-keys",
    );
    expect(g.status).toBe("not-met");
    expect(g.detail).toMatch(/the evidence is not valid/);
    const whole = run({
      evidence: with_(
        "tradeOnlyKeys",
        (s) =>
          ((s["keys"] as Rec[])[0] = { handle: fake, scopes: ["trade"], withdrawEnabled: false }),
      ),
    });
    expect(JSON.stringify(whole)).not.toContain(fake); // the report never repeats it
    expect(renderLiveGateMarkdown(whole)).not.toContain(fake);
  });

  it("the second approver is a named person who is not the one asking", () => {
    const approver = (by: string, requestedBy: string | null = "Alice Requester") => {
      const e = with_("secondApprover", (s) => (s["by"] = by));
      if (requestedBy === null) delete e["requestedBy"];
      else e["requestedBy"] = requestedBy;
      return status(e, "second-approver");
    };
    expect(approver("Bob Approver").status).toBe("met");
    for (const same of [
      "Alice Requester",
      "alice requester",
      "  ALICE   Requester ",
      "Ａlice Requester",
    ]) {
      const g = approver(same);
      expect(g.status, same).toBe("not-met");
    }
    // Leading and trailing blanks are refused outright; the rest fold to the same person.
    expect(approver("Alice  Requester").detail).toMatch(/asking/);
    expect(approver("Ａlice Requester").detail).toMatch(/asking/);
    expect(approver("Bob Approver", null).detail).toMatch(/requestedBy\) is not stated/);
  });

  it("evidence dated after the evaluation time does not count", () => {
    const future = "2024-04-16T00:00:00Z";
    for (const [section, id] of [
      ["complianceSignoff", "compliance-signoff"],
      ["jurisdictionCheck", "jurisdiction-check"],
      ["externalReview", "external-review"],
      ["tradeOnlyKeys", "trade-only-keys"],
      ["secondApprover", "second-approver"],
    ] as const) {
      const g = status(
        with_(section, (s) => (s["at"] = future)),
        id,
      );
      expect(g.status, section).toBe("not-met");
      expect(g.detail, section).toMatch(/after the evaluation time/);
    }
    // The same instant written with a different offset is not later.
    expect(
      status(
        with_("complianceSignoff", (s) => (s["at"] = "2024-04-15T14:00:00+02:00")),
        "compliance-signoff",
      ).status,
    ).toBe("met");
  });

  it("evidence that is not valid leaves every human gate unmet, with the reason, and the days alone", () => {
    const bad: unknown[] = [
      "approved",
      { ...goodEvidence(), approved: true }, // unknown key
      with_("complianceSignoff", (s) => (s["ref"] = "see the shared drive")), // not a reference
      with_("complianceSignoff", (s) => (s["ref"] = "doc:x\n")),
      with_("complianceSignoff", (s) => (s["by"] = "Carol\u0000")),
      with_("complianceSignoff", (s) => (s["at"] = "yesterday")),
      with_("jurisdictionCheck", (s) => (s["jurisdiction"] = "Germany")),
      with_("externalReview", (s) => (s["outcome"] = "fine")),
      with_("tradeOnlyKeys", (s) => (s["keys"] = "all")),
    ];
    for (const evidence of bad) {
      const r = run({ evidence });
      expect([...r.unmet].sort(), JSON.stringify(evidence)).toEqual(
        LIVE_GATE_IDS.filter((x) => x !== "clean-paper-days").sort(),
      );
      expect(gate(r, "compliance-signoff").detail).toMatch(/the evidence is not valid/);
      expect(gate(r, "clean-paper-days").status).toBe("met");
    }
  });

  it("bad arguments are errors, not a quiet pass", () => {
    expect(() => evaluateLiveGates({ asOf: "2024-04-15", paperDays: [] })).toThrow(RangeError);
    expect(() => evaluateLiveGates({ asOf: "now", paperDays: [] })).toThrow(RangeError);
    expect(() => evaluateLiveGates({ asOf: ASOF, paperDays: "30" as never })).toThrow(TypeError);
  });
});

describe("it only reports", () => {
  it("the report is a frozen plain value with no function in it", () => {
    const walk = (v: unknown, path: string): void => {
      expect(typeof v, path).not.toBe("function");
      if (v !== null && typeof v === "object") {
        expect(Object.isFrozen(v), path).toBe(true);
        for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
      }
    };
    walk(run(), "report");
    walk(run({ evidence: {} }), "report");
    expect(JSON.parse(renderLiveGateJson(run()))).toEqual(JSON.parse(JSON.stringify(run())));
  });

  it("says it decides nothing", () => {
    const r = run();
    expect(r.notice).toMatch(/only reports/);
    expect(r.notice).toMatch(/Nothing in this package can turn live trading on/);
    expect(r.notice).toMatch(/approval card in the vault console/);
    expect(r.allMet).toBe(true); // and still, a fact about evidence, not a switch
  });

  it("the package exports no way to switch on live trading", () => {
    const names = Object.keys(trading);
    const liveNamed = names.filter((n) => /live/i.test(n));
    for (const n of liveNamed) {
      expect(/^(LIVE_GATE_|LiveGate|evaluateLiveGates$|renderLiveGate)/.test(n), n).toBe(true);
    }
    expect(
      names.filter((n) =>
        /(enable|activate|promote|flip|switch|turn|go|set)_?live|live_?(mode|broker|order|account|trading)/i.test(
          n,
        ),
      ),
    ).toEqual([]);
    // The one broker class is the paper one, and it says so.
    expect(typeof trading.PaperBroker).toBe("function");
    expect(names.filter((n) => /^(Paper)?Broker/.test(n)).sort()).toEqual([
      "PaperBroker",
      "PaperBrokerConfig",
    ]);
  });
});

describe("output", () => {
  it("is deterministic and has no clock of its own", () => {
    const a = run();
    const b = run();
    expect(renderLiveGateJson(a)).toBe(renderLiveGateJson(b));
    expect(renderLiveGateMarkdown(a)).toBe(renderLiveGateMarkdown(b));
    expect(renderLiveGateJson(a).endsWith("\n")).toBe(true);
    const md = renderLiveGateMarkdown(a);
    expect(md).toContain("Evaluated at: 2024-04-15T12:00:00Z");
    expect(md).toContain("every gate is met");
  });

  it("escapes what people typed, and holds no raw HTML", () => {
    const e = with_(
      "complianceSignoff",
      (s) => (s["by"] = "*Eve* | <script>x</script> [a](http://x)"),
    );
    const md = renderLiveGateMarkdown(run({ evidence: e }));
    expect(md).toContain("\\*Eve\\* \\| \\<script\\>x\\</script\\> \\[a\\](http://x)");
    expect(md).not.toMatch(/(^|[^\\])<[a-z]/i);
  });

  it("matches the reviewed file for a checklist with unmet gates", async () => {
    const e = goodEvidence();
    delete e["externalReview"];
    e["tradeOnlyKeys"] = {
      keys: [
        { handle: "hv-secret://broker/paper-trade-key", scopes: ["trade"], withdrawEnabled: true },
      ],
      declaredBy: "Dan DevOps",
      at: "2024-04-11T10:00:00Z",
      ref: "ticket:HV-777",
    };
    const md = renderLiveGateMarkdown(
      run({ clock: clockOf(30, { 20: { dataGaps: 1 } }), evidence: e }),
    );
    expect(md).toContain("3 of 6 gates are not met");
    await expect(md).toMatchFileSnapshot("./golden/live-gates.md.golden");
  });
});
