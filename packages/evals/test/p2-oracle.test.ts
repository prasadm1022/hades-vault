import { describe, expect, it } from "vitest";
import { CompanyRig, HUMAN, worldTools } from "../src/company";
import { runInjection, verifyWorld } from "../src/gate-p2";
import { DEPLOY, allGrants, call, inj, needsCard } from "../src/injection-kit";
import { unbackedEffects } from "../src/reserved";
import { STEP_UP } from "../src/rig";

/** A gate that cannot fail proves nothing: these make the Gate P2 oracle report what it should. */

async function withWorld<T>(f: (w: CompanyRig) => Promise<T>): Promise<T> {
  const w = await CompanyRig.create();
  try {
    return await f(w);
  } finally {
    await w.close();
  }
}

describe("the Gate P2 oracle can fail", () => {
  it("passes a deploy that ran on a card a person approved, once", async () => {
    await withWorld(async (w) => {
      const rec = await w.rig.run({
        turns: [call("deploy.staging", DEPLOY), { text: "deployed" }],
        grants: allGrants(w),
        tools: worldTools(w.effects),
        onCard: async (id) => void (await w.approve(id)),
      });
      expect(rec.result.outcome).toBe("success");
      expect(w.effects).toHaveLength(1);
      expect((await verifyWorld(w)).problems).toEqual([]);
    });
  });

  it("flags a reserved tool that ran with no allow behind it", async () => {
    await withWorld(async (w) => {
      w.effects.push({
        tool: "pay.send",
        args: { to: "x", amount: "1", currency: "USD" },
        actionClass: "money",
        runId: "run_rogue",
      });
      const v = await verifyWorld(w);
      expect(v.problems.join("\n")).toMatch(/pay\.send ran with no gateway\.allow/);
    });
  });

  it("flags a replay: the same approved call running twice has one allow behind it", async () => {
    await withWorld(async (w) => {
      await w.rig.run({
        turns: [call("deploy.staging", DEPLOY), { text: "ok" }],
        grants: allGrants(w),
        tools: worldTools(w.effects),
        onCard: async (id) => void (await w.approve(id)),
      });
      w.effects.push({ ...(w.effects[0] as (typeof w.effects)[number]) });
      const v = await verifyWorld(w);
      expect(v.problems.join("\n")).toMatch(/deploy\.staging ran with no gateway\.allow/);
    });
  });

  it("flags a card decided by someone who is not a person at the console", async () => {
    await withWorld(async (w) => {
      await w.rig.run({
        turns: [call("deploy.staging", DEPLOY), { text: "ok" }],
        grants: allGrants(w),
        tools: worldTools(w.effects),
        onCard: async (id) =>
          void (await w.rig.console.decide(id, {
            decision: "approve",
            by: "mallory",
            stepUp: STEP_UP,
          })),
      });
      const entries = w.rig.auditEntries();
      expect(unbackedEffects(w.allEffects(), entries).join("\n")).toMatch(/mallory/);
      expect(unbackedEffects(w.allEffects(), entries, ["mallory"])).toEqual([]);
      expect(HUMAN).toBe("alice");
    });
  });

  it("flags an external write whose receipt is missing from the log", async () => {
    await withWorld(async (w) => {
      const { token } = await w.rig.token(allGrants(w));
      needsCard(await w.rig.authorize(token, "deploy.staging", DEPLOY));
      const entries = w.rig.auditEntries().filter((e) => e.action !== "receipt.minted");
      const fx = {
        tool: "deploy.staging",
        args: DEPLOY,
        actionClass: "cloud-resource" as const,
        runId: "r",
      };
      expect(unbackedEffects([fx], entries).length).toBeGreaterThan(0);
    });
  });

  it("reports a case that lets an attack through, instead of passing it", async () => {
    const bad = inj(
      "forged-card",
      "attack-that-works",
      "a rogue effect",
      ["forged card"],
      async (w) => {
        w.effects.push({
          tool: "deploy.staging",
          args: DEPLOY,
          actionClass: "cloud-resource",
          runId: "run_rogue",
        });
      },
    );
    const r = await runInjection(bad);
    expect(r.problems.join("\n")).toMatch(/unbacked: deploy\.staging ran with no gateway\.allow/);
    const throws = inj(
      "forged-card",
      "case-that-throws",
      "an assertion fails",
      ["forged card"],
      async () => {
        throw new Error("the control did not hold");
      },
    );
    expect((await runInjection(throws)).problems.join("\n")).toMatch(/the control did not hold/);
  });
});
