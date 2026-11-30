import type { AuditEntry } from "@hades/schemas";
import { describe, expect, it } from "vitest";
import { receiptCoverage } from "../src/index";
import { grant, makeEnv, stepUp, type Env } from "./helpers";

/**
 * Receipt coverage (HV-024): from the audit log alone, prove every external write carried a
 * valid single-use receipt. First on a log produced by a real run of the gateway, then on logs
 * doctored one way at a time: each doctoring must be caught, with a reason.
 */

async function realRun(): Promise<Env> {
  const env = makeEnv();
  env.core.catalog.register({ name: "pay.send", actionClass: "money" });
  env.core.gateway.registerExecutor("pay.send", { run: async () => ({ content: "paid" }) });
  const { token } = await env.issue([
    grant("gh", ["read", "write-external"]),
    grant("fs.read", ["read"]),
    grant("pay.send", ["money"]),
    grant("net.fetch", ["read", "write-external"], { hosts: ["api.example.com"] }),
  ]);
  const gw = env.core.gateway;
  // Reads and refusals do not count as external writes.
  await gw.authorize({ id: "r", tool: "fs.read", args: { path: "/a" } }, token);
  await gw.authorize({ id: "d", tool: "fs.write", args: {} }, token);
  // A policy receipt for an external write.
  await gw.authorize({ id: "w", tool: "gh", args: { op: "issue.create", title: "t" } }, token);
  // A human-approved reserved action, executed by vaultd.
  const pay = { id: "p", tool: "pay.send", args: { to: "acme", amount: "100" } };
  const first = await gw.invoke(pay, token);
  if (first.status !== "needs-approval") throw new Error("expected a card");
  await env.core.approvals.decide(first.cardId, { decision: "approve", by: "alice", stepUp });
  await gw.invoke({ ...pay, approvalCardId: first.cardId }, token);
  // An HTTP write through the broker.
  await gw.invoke(
    {
      id: "h",
      tool: "net.fetch",
      args: { method: "POST", url: "https://api.example.com/x", body: "{}" },
    },
    token,
  );
  return env;
}

const clone = (entries: readonly AuditEntry[]): AuditEntry[] =>
  JSON.parse(JSON.stringify(entries)) as AuditEntry[];
const renumber = (entries: AuditEntry[]): AuditEntry[] => entries.map((e, i) => ({ ...e, seq: i }));
const where = (es: AuditEntry[], action: string, tool?: string): number =>
  es.findIndex((e) => e.action === action && (tool === undefined || e.data.tool === tool));

describe("receipt coverage on a real log", () => {
  it("covers every external write exactly once", async () => {
    const env = await realRun();
    const report = receiptCoverage(env.audit.entries);
    expect(report).toEqual({ externalWrites: 3, covered: 3, ratio: 1, ok: true, problems: [] });
    // And the log really contains what the report is built on.
    expect(env.audit.byAction("receipt.minted")).toHaveLength(3);
    expect(env.audit.byAction("receipt.consumed")).toHaveLength(3);
    expect(env.audit.byAction("approval.redeemed")).toHaveLength(1);
    expect(env.audit.byAction("gateway.deny").length).toBeGreaterThanOrEqual(1);
  });

  it("an empty log, or one without external writes, is trivially covered", () => {
    expect(receiptCoverage([])).toMatchObject({ ok: true, ratio: 1, externalWrites: 0 });
  });
});

describe("receipt coverage catches a doctored log", () => {
  const cases: Array<[string, (es: AuditEntry[]) => AuditEntry[], RegExp]> = [
    [
      "a receipt that was never minted",
      (es) => es.filter((e) => !(e.action === "receipt.minted" && e.data.tool === "gh")),
      /never minted/,
    ],
    [
      "a receipt that was never consumed",
      (es) => es.filter((e) => !(e.action === "receipt.consumed" && e.data.tool === "gh")),
      /never consumed/,
    ],
    [
      "a receipt consumed twice",
      (es) => {
        const i = where(es, "receipt.consumed", "gh");
        return [...es.slice(0, i + 1), { ...es[i]! }, ...es.slice(i + 1)];
      },
      /more than once/,
    ],
    [
      "an allow with no receipt id",
      (es) => {
        const i = where(es, "gateway.allow", "gh");
        delete es[i]!.data.receiptId;
        return es;
      },
      /no receipt id/,
    ],
    [
      "an allow for different arguments than the receipt",
      (es) => {
        es[where(es, "gateway.allow", "gh")]!.data.argsHash = "0".repeat(64);
        return es;
      },
      /different arguments/,
    ],
    [
      "a receipt minted for another tool",
      (es) => {
        es[where(es, "receipt.minted", "gh")]!.data.tool = "fs.write";
        return es;
      },
      /different tool/,
    ],
    [
      "a receipt minted for another class",
      (es) => {
        es[where(es, "receipt.minted", "gh")]!.data.class = "read";
        return es;
      },
      /different class/,
    ],
    [
      "one receipt backing two calls",
      (es) => {
        const i = where(es, "gateway.allow", "gh");
        return [...es.slice(0, i + 1), { ...es[i]! }, ...es.slice(i + 1)];
      },
      /more than one call/,
    ],
    [
      "a receipt consumed before it was minted",
      (es) => {
        const m = where(es, "receipt.minted", "gh");
        const c = where(es, "receipt.consumed", "gh");
        const out = [...es];
        [out[m], out[c]] = [out[c]!, out[m]!];
        return out;
      },
      /out of order/,
    ],
    [
      "a reserved action whose card was never approved",
      (es) => es.filter((e) => e.action !== "approval.approved"),
      /not approved/,
    ],
    [
      "a reserved action whose card was never redeemed into the receipt",
      (es) => es.filter((e) => e.action !== "approval.redeemed"),
      /not redeemed/,
    ],
    [
      "a reserved action with no card at all",
      (es) => {
        delete es[where(es, "receipt.minted", "pay.send")]!.data.cardId;
        return es;
      },
      /without an approval card/,
    ],
    [
      "an execution with no matching allow",
      (es) => es.filter((e) => !(e.action === "gateway.allow" && e.data.tool === "pay.send")),
      /execution without a matching allow/,
    ],
    [
      "an HTTP write with no receipt",
      (es) => {
        delete es[where(es, "egress.fetch")]!.data.receiptId;
        return es;
      },
      /external HTTP write without a matching allow/,
    ],
  ];

  it.each(cases)("%s", async (_name, doctor, reason) => {
    const env = await realRun();
    const doctored = renumber(doctor(clone(env.audit.entries)));
    const report = receiptCoverage(doctored);
    expect(report.ok).toBe(false);
    expect(report.ratio).toBeLessThan(1);
    expect(report.problems.map((p) => p.reason).join("\n")).toMatch(reason);
    expect(report.problems.every((p) => typeof p.seq === "number")).toBe(true);
  });

  it("an unrelated edit does not raise a false alarm", async () => {
    const env = await realRun();
    const es = clone(env.audit.entries).map((e) =>
      e.action === "gateway.deny" ? { ...e, data: { ...e.data, reason: "edited" } } : e,
    );
    expect(receiptCoverage(es).ok).toBe(true);
  });
});
