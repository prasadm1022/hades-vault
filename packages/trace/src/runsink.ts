/**
 * A `RunEventSink` that writes a real run into the trace bus, so `hades run` shows up in the
 * console's run feed without the agent loop knowing the console exists.
 *
 * Only what actually happened is emitted: a turn start, model turns, tool calls, the completed
 * run, and one honest affect delta when a run fails. Events that cannot satisfy the contract (a
 * run with no ticket) are not invented into shape; they are simply not projected.
 */
import type { RunEvent, RunEventSink } from "@hades/runtime";
import type { TraceBus } from "./bus";
import type { Tier } from "./events";

export interface SeatRef {
  seatId: string;
  /** The console department id the seat sits in. */
  deptId: string;
  tier: Tier;
}

export interface RunSinkDeps {
  bus: TraceBus;
  /** Resolve an employee id to its seat. Undefined means the seat is not on the floor. */
  seatOf: (employeeId: string) => SeatRef | undefined;
  now?: () => Date;
}

interface RunState {
  employeeId: string;
  ticketId?: string;
  taskType: string;
  startedAt: number;
  model: string;
  teacher: boolean;
  tools: string[];
}

const describe = (args: unknown): string => {
  if (args === null || typeof args !== "object") return "";
  const record = args as Record<string, unknown>;
  for (const key of ["path", "file", "command", "url", "pattern", "query", "name", "target"]) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value.slice(0, 120);
  }
  const first = Object.values(record).find((v) => typeof v === "string");
  return typeof first === "string" ? first.slice(0, 120) : "";
};

const outcomeOf = (outcome: string): "ok" | "fail" | "rework" => {
  if (outcome === "failure" || outcome === "aborted" || outcome === "budget-exceeded")
    return "fail";
  return "ok";
};

/** Wrap one run. State is per sink instance: `hades run` runs one ticket at a time. */
export const createRunTraceSink = (deps: RunSinkDeps): RunEventSink => {
  let state: RunState | undefined;

  const emit = (e: RunEvent): void => {
    switch (e.type) {
      case "run-start": {
        const seat = deps.seatOf(e.employeeId);
        state = {
          employeeId: e.employeeId,
          ...(e.ticketId ? { ticketId: e.ticketId } : {}),
          taskType: e.taskType,
          startedAt: Date.parse(e.at) || (deps.now?.() ?? new Date()).getTime(),
          model: "",
          teacher: false,
          tools: [],
        };
        if (seat && e.ticketId) {
          deps.bus.append({
            t: "turn.start",
            seatId: seat.seatId,
            ticketId: e.ticketId,
            activity: e.taskType,
          });
        }
        return;
      }
      case "model-call": {
        if (!state) return;
        if (e.model) state.model = e.model;
        if (e.tier) state.teacher = e.tier === "teacher";
        if (state.ticketId) {
          const seat = deps.seatOf(state.employeeId);
          if (seat) {
            deps.bus.append({
              t: "turn.step",
              seatId: seat.seatId,
              ticketId: state.ticketId,
              text: `turn ${e.turn} · ${e.model || "model"} · ${e.ok ? "ok" : "failed"}`,
              icon: e.ok ? "model" : "alert",
            });
          }
        }
        return;
      }
      case "tool-call": {
        if (!state) return;
        state.tools.push(e.tool);
        if (state.ticketId) {
          const seat = deps.seatOf(state.employeeId);
          if (seat) {
            deps.bus.append({
              t: "tool.use",
              seatId: seat.seatId,
              ticketId: state.ticketId,
              tool: e.tool,
              target: describe(e.args),
            });
          }
        }
        return;
      }
      case "run-end": {
        if (!state) return;
        const seat = deps.seatOf(state.employeeId);
        const ticketId = state.ticketId;
        const outcome = outcomeOf(e.outcome);
        const at = Date.parse(e.at) || (deps.now?.() ?? new Date()).getTime();
        if (seat && ticketId) {
          deps.bus.append({
            t: "run.completed",
            run: {
              id: e.runId,
              seatId: seat.seatId,
              deptId: seat.deptId,
              ticketId,
              ts: at,
              model: state.model || e.reason,
              teacher: state.teacher,
              tier: seat.tier,
              usd: e.costUsdMicros / 1e6,
              tokensIn: e.usage.inputTokens,
              tokensOut: e.usage.outputTokens,
              ms: Math.max(0, at - state.startedAt),
              outcome,
              summary: (e.finalText || e.reason).replace(/\s+/g, " ").slice(0, 180),
              tool: state.tools[state.tools.length - 1] ?? "model",
            },
          });
        }
        if (seat && outcome === "fail") {
          // A failed run is a real strain signal; the console clamps the delta.
          deps.bus.append({
            t: "seat.affect",
            seatId: seat.seatId,
            delta: { stress: 0.08, mood: -0.05, energy: -0.04 },
            reason: "a run failed",
            kind: "spike",
          });
        }
        state = undefined;
        return;
      }
      default:
        return;
    }
  };

  return {
    emit: (e) => {
      try {
        emit(e);
      } catch {
        // A trace sink must never break the run it is watching (same rule as every other sink).
      }
    },
  };
};
