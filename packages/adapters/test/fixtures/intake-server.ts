/**
 * A real stdio server for the intake test: the actual server code over an in-memory intake, run as
 * a child process by `test/intake.test.ts`. Every submission it receives is appended to the file
 * named by INTAKE_LOG (one JSON object per line) so the test can see what reached the port.
 * Nothing here touches the network.
 */
import { appendFileSync } from "node:fs";
import type { Charter, Goal } from "@hades/schemas";
import { serveIntakeOverStdio, type IntakeApi } from "../../src/index";

const log = process.env.INTAKE_LOG;
const goals = new Map<string, Goal>();
const charters: Charter[] = [];
let n = 0;

const NOW = "2026-11-30T12:00:00.000Z";
goals.set("goal_console", {
  id: "goal_console",
  text: "Private plan typed in the console",
  source: "console",
  status: "active",
  taint: { tainted: false, sources: [] },
  createdAt: NOW,
});

const api: IntakeApi = {
  async submitGoal(input) {
    if (log) appendFileSync(log, `${JSON.stringify(input)}\n`);
    const goal: Goal = {
      id: `goal_${++n}`,
      text: input.text,
      source: input.source,
      status: "draft",
      taint: input.taint,
      createdAt: NOW,
    };
    goals.set(goal.id, goal);
    return goal;
  },
  async getGoal(id) {
    return goals.get(id);
  },
  async listCharters({ goalId }) {
    return charters.filter((c) => !goalId || c.goalId === goalId);
  },
};

await serveIntakeOverStdio(api);
