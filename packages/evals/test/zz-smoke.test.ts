import { describe, expect, it } from "vitest";
import { CompanyRig } from "../src/company";
import { GOALS, driveGoal } from "../src/goals";

describe("smoke", () => {
  for (const g of GOALS) {
    it(g.id, async () => {
      const w = await CompanyRig.create();
      try {
        const r = await driveGoal(w, g);
        console.log(g.id, JSON.stringify({ accepted: r.accepted, charter: r.charterStatus, failed: r.failedAttempts, runs: r.runs, esc: r.escalated, tickets: r.tickets.map(t=>[t.department,t.status,t.sopStatus,t.sop]), cards: r.gatewayCards.length, reserved: r.reservedExecuted, ext: r.externalWrites, problems: r.problems }));
        expect(r.problems).toEqual([]);
      } finally {
        await w.close();
      }
    });
  }
});
