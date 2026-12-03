/**
 * Shared by the pack and learning tests: a packs directory with only the Marketing pack, a scripted
 * model that answers each stage with exactly the evidence its gates ask for (and writes down what it
 * was told), and a ticket opened the way the user's timer opens one: `schedule run-due`.
 */
import { cpSync } from "node:fs";
import { join } from "node:path";
import { PACKS_ROOT } from "@hades/packs";
import { SOP_STAGES, SqliteOrgStore, stageGates } from "@hades/org";
import { ScriptedProvider, type ScriptTurn } from "@hades/runtime";
import type { ProviderRequest } from "@hades/schemas";
import { demoPricing, type CliContext, type ProviderChoice } from "../src";
import { hades, type Home } from "./helpers";

export const SOP = "social-listening-digest";
export const CHARTER = "ch_marketing";
/** Retro lessons must survive learning's screen: no URL, no host, no secret, no way round a gate. */
export const LESSON =
  "State the six-hour window in the first line so a reader sees what it covers.";

/** A packs directory holding a copy of the Marketing pack only; tests change copies, never the shipped files. */
export function marketingPacksRoot(scratch: string): string {
  const root = join(scratch, "packs");
  cpSync(join(PACKS_ROOT, "marketing"), join(root, "marketing"), { recursive: true });
  return root;
}

export interface Seen {
  /** The system prompt of every model call: names the employee's role and the SOP's procedure. */
  systems: string[];
  tasks: string[];
}

const textOf = (m: ProviderRequest["messages"][number] | undefined): string =>
  (m?.content ?? [])
    .map((b) => (b.type === "text" ? b.text : ""))
    .filter(Boolean)
    .join("\n");

/** Answers the stage named at the top of the task; one piece of evidence per gate, the retro adds a lesson. */
export function marketingBrain(seen: Seen): (req: ProviderRequest) => ScriptTurn {
  return (req) => {
    const task = textOf(req.messages.find((m) => m.role === "user"));
    seen.systems.push(req.system ?? "");
    seen.tasks.push(task);
    const stage = SOP_STAGES.find((s) => task.startsWith(`Stage: ${s}`));
    const usage = { inputTokens: 1500, outputTokens: 400 };
    if (!stage) return { text: "I could not tell which stage this is.", usage };
    const evidence = stageGates(stage, "marketing").map((anyOf) => ({
      kind: anyOf.find((k) => k !== "approval") ?? anyOf[0],
      ref: `${stage}.md`,
      summary: `scripted ${stage} evidence`,
    }));
    const report = {
      verdict: "pass",
      evidence,
      findings: [],
      lessons: stage === "retro" ? [LESSON] : [],
      breaches: [],
    };
    return {
      text: `Finished the ${stage} stage.\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\``,
      usage,
    };
  };
}

export const marketingProvider =
  (seen: Seen): (() => ProviderChoice) =>
  () => ({
    provider: new ScriptedProvider([marketingBrain(seen)], { strict: false }),
    model: "scripted-model",
    pricing: demoPricing(),
  });

/**
 * A charter a person already confirmed (put straight into the store: routing is not under test), a
 * budget, and the schedule enabled for it. Nothing is opened yet.
 */
export async function prepareMarketing(h: Home, ctx: Partial<CliContext>): Promise<void> {
  const store = new SqliteOrgStore(h.paths.orgDb);
  try {
    store.goals.put({
      id: "goal_marketing",
      text: "Listen to what people say about us, every six hours",
      source: "console",
      status: "active",
      taint: { tainted: false, sources: [] },
      createdAt: "2026-11-01T00:00:00.000Z",
    });
    store.charters.put({
      id: CHARTER,
      goalId: "goal_marketing",
      title: "Social listening",
      objectives: ["A digest of mentions every six hours"],
      constraints: [],
      successCriteria: ["Every slot has a digest or a stated gap"],
      priority: 3,
      leadDepartment: "marketing",
      supportingDepartments: [],
      status: "active",
    } as never);
  } finally {
    store.close();
  }
  const person = { interactive: true };
  const steps: [string[], object][] = [
    [["budget", "set", "marketing", "25"], person],
    [["schedule", "enable", SOP, "--charter", CHARTER], person],
  ];
  for (const [argv, io] of steps) {
    const r = await hades(h.home, [...argv, "--json"], { ctx, io });
    if (r.code !== 0) throw new Error(`${argv.join(" ")} failed: ${r.out} ${r.err}`);
  }
}

/** `prepareMarketing`, then one `run-due`. Returns the ticket that slot opened. */
export async function openMarketingTicket(h: Home, ctx: Partial<CliContext>): Promise<string> {
  await prepareMarketing(h, ctx);
  const due = await hades(h.home, ["schedule", "run-due", "--json"], { ctx });
  const opened = (due.json().result as { opened?: { ticketId: string }[] } | undefined)?.opened;
  if (due.code !== 0 || !opened?.[0])
    throw new Error(`run-due opened nothing: ${due.out} ${due.err}`);
  return opened[0].ticketId;
}
