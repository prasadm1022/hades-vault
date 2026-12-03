/**
 * `hades learn`: what the learning plane has kept (`status`), and the switch that makes `run`
 * record (`on`, `off`). There is deliberately no `promote`: a candidate skill moves up only with
 * the security lead's signature and a card a person approved, and nothing in this process holds
 * that key (see `learning.ts`).
 */
import { chmodSync, existsSync } from "node:fs";
import { openSqliteStore, type LearningStore } from "@hades/learning";
import type { GraduationLevel } from "@hades/schemas";
import { argc, type CommandSpec, type Invocation, type Outcome } from "../command";
import { readConfig, writeConfig, type HadesConfig } from "../config";
import { CliError, ExitCode } from "../exit";
import { clean } from "../io";
import { unlockTraceKey } from "../learning";
import { count, table } from "../render";
import { connect } from "../vaultctl";
import { passphraseFor } from "./init";

const LEVELS: readonly GraduationLevel[] = ["G0", "G1", "G2", "G3"];
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export interface TaskTypeRow {
  taskType: string;
  runs: number;
  kept: number;
  withheld: number;
  employees: number;
  /** How many employees are at each level for this task type; one with no record is at G0. */
  levels: Record<GraduationLevel, number>;
  highest: GraduationLevel;
}

export interface LearnStatus {
  recording: boolean;
  /** Is there a store yet? Nothing creates it but the first recorded run (or `learn on`). */
  store: boolean;
  traces: {
    total: number;
    /** Steps and arguments are in the sealed body. */
    kept: number;
    /** The provider-terms gate blocked the model: only outcome, cost and executor were kept. */
    withheld: number;
    tainted: number;
    /** May be learned from: terms allow it and the run read nothing from outside. */
    trainingAllowed: number;
    outcomes: Record<string, number>;
  };
  taskTypes: TaskTypeRow[];
  candidates: {
    total: number;
    byStatus: Record<string, number>;
    quarantine: {
      id: string;
      name: string;
      kind: string;
      taskType: string;
      level: string;
      scan: string;
      sources: number;
      employees: number;
    }[];
  };
  lessons: {
    total: number;
    byStatus: Record<string, number>;
    held: {
      id: string;
      taskType: string;
      kind: string;
      reason: string | null;
      unlocksAt: string | null;
      text: string;
    }[];
  };
  spotChecksPending: number;
  /** Always 0 from this command: the CLI wires no promotion. */
  promotions: number;
}

/** Reads the store; nothing here opens a sealed body, so it needs no passphrase and no key. */
export function summarise(store: LearningStore, recording: boolean): LearnStatus {
  const traces = store.traces.list();
  const grads = store.graduations.list();
  const byTask = new Map<string, { runs: typeof traces; people: Map<string, GraduationLevel> }>();
  const slot = (taskType: string) => {
    let s = byTask.get(taskType);
    if (!s) byTask.set(taskType, (s = { runs: [], people: new Map() }));
    return s;
  };
  for (const t of traces) {
    const s = slot(t.taskType);
    s.runs.push(t);
    s.people.set(t.employeeId, "G0"); // the teacher executes until a graduation record says otherwise
  }
  for (const g of grads) slot(g.taskType).people.set(g.employeeId, g.level);
  const taskTypes: TaskTypeRow[] = [...byTask.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([taskType, s]) => {
      const levels = { G0: 0, G1: 0, G2: 0, G3: 0 };
      for (const l of s.people.values()) levels[l]++;
      const highest = [...LEVELS].reverse().find((l) => levels[l] > 0) ?? "G0";
      return {
        taskType,
        runs: s.runs.length,
        kept: s.runs.filter((t) => !t.contentWithheld).length,
        withheld: s.runs.filter((t) => t.contentWithheld).length,
        employees: s.people.size,
        levels,
        highest,
      };
    });
  const candidates = store.candidates.list();
  const lessons = store.lessons.list();
  return {
    recording,
    store: true,
    traces: {
      total: traces.length,
      kept: traces.filter((t) => !t.contentWithheld).length,
      withheld: traces.filter((t) => t.contentWithheld).length,
      tainted: traces.filter((t) => t.tainted).length,
      trainingAllowed: traces.filter((t) => t.trainingAllowed).length,
      outcomes: count(traces, (t) => t.outcome),
    },
    taskTypes,
    candidates: {
      total: candidates.length,
      byStatus: count(candidates, (c) => c.status),
      quarantine: candidates
        .filter((c) => c.status === "quarantine")
        .map((c) => ({
          id: c.id,
          name: c.name,
          kind: c.kind,
          taskType: c.taskType,
          level: c.level,
          scan: c.scan.decision,
          sources: c.sourceTraceIds.length,
          employees: c.employeeIds.length,
        })),
    },
    lessons: {
      total: lessons.length,
      byStatus: count(lessons, (l) => l.status),
      held: lessons
        .filter((l) => l.status === "held")
        .map((l) => ({
          id: l.id,
          taskType: l.taskType,
          kind: l.kind,
          reason: l.heldReason ?? null,
          unlocksAt: l.unlocksAt ?? null,
          text: clip(clean(l.text), 200),
        })),
    },
    spotChecksPending: store.spotChecks.list({ status: "pending" }).length,
    promotions: 0,
  };
}

const EMPTY: Omit<LearnStatus, "recording"> = {
  store: false,
  traces: { total: 0, kept: 0, withheld: 0, tainted: 0, trainingAllowed: 0, outcomes: {} },
  taskTypes: [],
  candidates: { total: 0, byStatus: {}, quarantine: [] },
  lessons: { total: 0, byStatus: {}, held: [] },
  spotChecksPending: 0,
  promotions: 0,
};

function render(s: LearnStatus): string {
  const lines = [
    s.recording
      ? "recording: on (each run asks for the vault passphrase to seal its trace)"
      : "recording: off (hades learn on)",
  ];
  if (!s.store) {
    lines.push("nothing has been recorded yet");
    return lines.join("\n");
  }
  lines.push(
    `runs recorded: ${s.traces.total} (${s.traces.kept} kept in full, ${s.traces.withheld} withheld by the provider-terms gate, ${s.traces.tainted} tainted, ${s.traces.trainingAllowed} may be learned from)`,
  );
  if (s.taskTypes.length) {
    lines.push(
      "",
      table(
        ["task type", "runs", "kept", "withheld", "G0", "G1", "G2", "G3", "highest"],
        s.taskTypes.map((t) => [
          t.taskType,
          String(t.runs),
          String(t.kept),
          String(t.withheld),
          String(t.levels.G0),
          String(t.levels.G1),
          String(t.levels.G2),
          String(t.levels.G3),
          t.highest,
        ]),
      ),
      "(G0 to G3 count employees: G0 the teacher executes, G3 the employee on its own brain)",
    );
  }
  lines.push("", `candidate skills in quarantine: ${s.candidates.quarantine.length}`);
  for (const c of s.candidates.quarantine) {
    lines.push(
      `  ${clean(c.name)} (${c.kind}, ${clean(c.taskType)}): level ${c.level}, scan ${c.scan}, from ${c.sources} run(s) by ${c.employees} employee(s)`,
    );
  }
  lines.push(`held lessons: ${s.lessons.held.length}`);
  for (const l of s.lessons.held) {
    lines.push(
      `  ${clean(l.taskType)}: ${l.text} [held: ${clean(l.reason ?? "no reason recorded")}]`,
    );
  }
  lines.push(
    `spot checks waiting for a person: ${s.spotChecksPending}`,
    "Nothing here is promoted by this command: a promotion needs confirmations, the security lead's signature and an approved card.",
  );
  return lines.join("\n");
}

/** Best effort: the switch works with vaultd down; it is only not in the audit log then. */
async function audited(
  inv: Invocation,
  action: string,
  data: Record<string, unknown>,
): Promise<boolean> {
  try {
    const c = await connect(inv.paths, { console: false });
    try {
      await c.runtime.ports.audit.append({ actor: "cli", action, subject: "learning", data });
      return true;
    } finally {
      c.close();
    }
  } catch {
    return false;
  }
}

async function turnOn(inv: Invocation, cfg: HadesConfig): Promise<Outcome> {
  const { ctx, paths } = inv;
  const passphrase = await passphraseFor(inv, {
    confirm: false,
    prompt: "Vault passphrase (checked now; each recorded run asks for it again): ",
  });
  const key = await unlockTraceKey(cfg, passphrase, ctx.testKdf);
  try {
    // A real round trip through the vault's field cipher, so "on" means it works.
    const ref = { table: "traces", column: "sealed", rowId: "learn-on-check" } as const;
    if (key.cipher.open(ref, key.cipher.seal(ref, "ok")) !== "ok") {
      throw new CliError(
        ExitCode.failure,
        "the trace cipher did not round-trip; recording stays off",
      );
    }
  } finally {
    key.lock();
  }
  const was = cfg.learning.record;
  if (!was) writeConfig(paths, { ...cfg, learning: { record: true } });
  if (!existsSync(paths.learningDb)) {
    openSqliteStore(paths.learningDb).close();
    chmodSync(paths.learningDb, 0o600);
  }
  const logged = await audited(inv, "learning.recording-on", {});
  return {
    data: { recording: true, changed: !was, audited: logged },
    text: [
      was ? "recording was already on." : "recording is on.",
      "Each `hades run` asks for the vault passphrase to seal its trace; with no terminal (or --passphrase-stdin) a run goes ahead unrecorded and says so.",
      "Whether a run's content is kept is the provider-terms gate's call, not this switch's.",
      logged ? "" : "(vaultd is not running, so this was not audited.)",
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

async function turnOff(inv: Invocation, cfg: HadesConfig): Promise<Outcome> {
  // Stopping is always allowed: no terminal, no proof, and it works with vaultd down.
  const was = cfg.learning.record;
  if (was) writeConfig(inv.paths, { ...cfg, learning: { record: false } });
  const logged = await audited(inv, "learning.recording-off", {});
  return {
    data: { recording: false, changed: was, audited: logged },
    text: `recording is off. What was already recorded stays sealed in ${inv.paths.learningDb}.${logged ? "" : " (vaultd is not running, so this was not audited.)"}`,
  };
}

export const learnCommand: CommandSpec = {
  name: "learn",
  summary: "the learning plane: what runs left behind, and the switch that records them",
  usage: ["learn status", "learn on [--passphrase-stdin]", "learn off"],
  subcommands: ["status", "on", "off"],
  defaultSub: "status",
  options: {
    "passphrase-stdin": { type: "boolean", description: "(on) read the passphrase from stdin" },
  },
  async run(inv): Promise<Outcome> {
    argc(inv, 0, 0, "no arguments");
    const cfg = readConfig(inv.paths);
    if (inv.sub === "on") return turnOn(inv, cfg);
    if (inv.sub === "off") return turnOff(inv, cfg);
    const recording = cfg.learning.record;
    if (!existsSync(inv.paths.learningDb)) {
      const empty: LearnStatus = { recording, ...EMPTY };
      return { data: empty, text: render(empty) };
    }
    const store = openSqliteStore(inv.paths.learningDb);
    try {
      const status = summarise(store, recording);
      return { data: status, text: render(status) };
    } finally {
      store.close();
    }
  },
};
