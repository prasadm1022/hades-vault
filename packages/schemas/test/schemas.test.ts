import { describe, expect, it } from "vitest";
import {
  ApprovalCard,
  CLEAN_TAINT,
  Charter,
  Grant,
  Money,
  RESERVED_CLASSES,
  Trace,
  WorkTicket,
  canonicalJson,
  hashArgs,
  mergeTaint,
  newId,
  sha256Hex,
} from "../src/index";

describe("util", () => {
  it("canonicalJson sorts keys and is stable", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe(
      '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}',
    );
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });
  it("canonicalJson rejects values that cannot be hashed safely", () => {
    expect(() => canonicalJson({ a: Number.NaN })).toThrow();
    expect(() => canonicalJson({ a: 1n })).toThrow();
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(() => canonicalJson(cyc)).toThrow();
  });
  it("hashArgs binds tool and args, ignoring key order", () => {
    expect(hashArgs("git.push", { a: 1, b: 2 })).toBe(hashArgs("git.push", { b: 2, a: 1 }));
    expect(hashArgs("git.push", { a: 1 })).not.toBe(hashArgs("git.pull", { a: 1 }));
    expect(hashArgs("git.push", { a: 1 })).not.toBe(hashArgs("git.push", { a: 2 }));
    expect(hashArgs("x", {})).toMatch(/^[a-f0-9]{64}$/);
  });
  it("sha256Hex matches a known vector", () => {
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
  it("newId is prefixed, unique and time-sortable", () => {
    const a = newId("run", new Date("2026-01-01T00:00:00Z"));
    const b = newId("run", new Date("2026-01-01T00:00:01Z"));
    expect(a).toMatch(/^run_[0-9a-z]{26}$/);
    expect(a < b).toBe(true);
    expect(new Set(Array.from({ length: 100 }, () => newId("x"))).size).toBe(100);
    expect(() => newId("Bad Prefix")).toThrow();
  });
});

describe("common", () => {
  it("Money carries integer minor units as a string", () => {
    expect(
      Money.parse({ amountMinor: "1000000000000000000", currency: "ETH", scale: 18 }),
    ).toBeTruthy();
    expect(() => Money.parse({ amountMinor: "1.5", currency: "USD", scale: 2 })).toThrow();
  });
  it("taint merges monotonically", () => {
    const t = mergeTaint(CLEAN_TAINT, { tainted: true, sources: ["web:example.com"] });
    expect(t.tainted).toBe(true);
    expect(mergeTaint(t, CLEAN_TAINT).tainted).toBe(true);
  });
  it("reserved classes cover money, trading, credentials, cloud, publishing and irreversible", () => {
    expect([...RESERVED_CLASSES].sort()).toEqual(
      ["cloud-resource", "credential", "irreversible", "money", "publish", "trading"].sort(),
    );
  });
});

describe("entities", () => {
  const now = "2026-11-29T10:00:00Z";
  it("Grant defaults constraints", () => {
    expect(Grant.parse({ tool: "fs.read", classes: ["read"] }).constraints).toEqual({});
    expect(() => Grant.parse({ tool: "fs.read", classes: [] })).toThrow();
  });
  it("ApprovalCard requires the human-facing restatement fields", () => {
    const card = ApprovalCard.parse({
      id: "card_1",
      kind: "reserved-action",
      actionClass: "money",
      title: "Pay invoice",
      summary: "Pay 120.00 USD to ACME",
      requestedBy: "emp_1",
      requires: { stepUp: true, secondApprover: false },
      status: "pending",
      createdAt: now,
      expiresAt: "2026-11-30T10:00:00Z",
    });
    expect(card.facts).toEqual({});
  });
  it("Charter needs objectives and success criteria", () => {
    expect(() =>
      Charter.parse({
        id: "c1",
        goalId: "g1",
        title: "t",
        objectives: [],
        successCriteria: [],
        priority: 1,
        leadDepartment: "executive",
        status: "draft",
      }),
    ).toThrow();
  });
  it("WorkTicket caps fix rounds at 3", () => {
    const base = {
      id: "t1",
      charterId: "c1",
      title: "x",
      description: "y",
      department: "software-development",
      taskType: "software-development.lint-fix",
      stage: "build",
      status: "open",
      createdAt: now,
      updatedAt: now,
    };
    expect(WorkTicket.parse({ ...base, fixRounds: 3 }).fixRounds).toBe(3);
    expect(() => WorkTicket.parse({ ...base, fixRounds: 4 })).toThrow();
  });
  it("Trace is scrubbed and versioned", () => {
    const trace = {
      schemaVersion: 1,
      id: "tr1",
      runId: "r1",
      employeeId: "e1",
      taskType: "software-development.lint-fix",
      executor: { kind: "teacher", provider: "claude-code", plan: "api", model: "m" },
      steps: [],
      outcome: "success",
      cost: { inputTokens: 1, outputTokens: 1, usdMicros: 10 },
      taint: { tainted: false, sources: [] },
      trainingAllowed: false,
      scrubbed: true,
      startedAt: now,
      endedAt: now,
    };
    expect(Trace.parse(trace).scrubbed).toBe(true);
    expect(() => Trace.parse({ ...trace, scrubbed: false })).toThrow();
    expect(() => Trace.parse({ ...trace, schemaVersion: 2 })).toThrow();
  });
});
