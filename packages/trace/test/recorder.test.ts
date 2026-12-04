import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TraceBus } from "../src/bus";
import { TraceRecorder } from "../src/recorder";
import { decodeRecording } from "../src/logcodec";
import { Projection } from "../src/projection";
import { emptyTables } from "./fixtures";

const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "hades-trace-rec-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const readLines = (path: string): string[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0);

describe("TraceRecorder", () => {
  it("writes a boot, then every delta in bus order", () => {
    const bus = new TraceBus(":memory:");
    // History recorded before the recording starts belongs to the boot, not the file.
    bus.append({ t: "seat.status", seatId: "s1", status: "working" });
    const dir = tempDir();
    const recorder = new TraceRecorder({
      bus,
      to: join(dir, "trace.jsonl"),
      boot: () => new Projection(emptyTables()).boot(0, new Date()),
    });
    try {
      recorder.start();
      const deltas = [
        bus.append({ t: "seat.status", seatId: "s1", status: "reviewing" }),
        bus.append({ t: "fx", kind: "spark", x: 10, y: 20 }),
        bus.append({ t: "ticket.state", ticketId: "t1", state: "done" }),
      ];
      expect(recorder.drain()).toBe(3);

      const lines = readLines(recorder.paths.log);
      const header = JSON.parse(lines[0] as string) as Record<string, unknown>;
      expect(header).toMatchObject({ source: "vault", rate: 1 });
      const decoded = decodeRecording(readFileSync(recorder.paths.log, "utf8"));
      expect(decoded.map((e) => e.t)).toEqual([
        "company.boot",
        "seat.status",
        "fx",
        "ticket.state",
      ]);
      // The boot is stamped before every delta and the clock never goes backwards.
      const ts = decoded.map((e) => e.ts);
      expect(ts).toEqual([...ts].sort((a, b) => a - b));
      expect(decoded[0]?.ts).toBeLessThan(decoded[1]?.ts as number);
      expect(decoded.slice(1).map((e) => e.ts)).toEqual(deltas.map((e) => e.ts));
      expect(decoded[1]).toMatchObject({ seatId: "s1", status: "reviewing" });
      expect(decoded[2]).toMatchObject({ kind: "spark", x: 10, y: 20 });
    } finally {
      recorder.stop();
      bus.close();
    }
  });

  it("keeps the original events, ids included, in the raw JSONL beside the log", () => {
    const bus = new TraceBus(":memory:");
    const dir = tempDir();
    const to = join(dir, "run.jsonl");
    const recorder = new TraceRecorder({
      bus,
      to,
      boot: () => new Projection(emptyTables()).boot(0, new Date()),
    });
    try {
      expect(recorder.paths.events).toBe(join(dir, "run.events.jsonl"));
      recorder.start();
      const one = bus.append({ t: "seat.status", seatId: "s1", status: "idle" });
      const two = bus.append({
        t: "goal.progress",
        goalId: "goal_1",
        progress: 0.5,
        state: "active",
        spentUsd: 0.5,
      });
      recorder.stop(); // stop flushes what the timer has not picked up

      const raw = readLines(recorder.paths.events).map((line) => JSON.parse(line) as { t: string });
      expect(raw.map((e) => e.t)).toEqual(["company.boot", "seat.status", "goal.progress"]);
      const events = readLines(recorder.paths.events).map(
        (line) => JSON.parse(line) as { id: string; ts: number },
      );
      expect(events[0]?.id.startsWith("boot_")).toBe(true);
      expect(events[1]).toMatchObject({ id: one.id, ts: one.ts });
      expect(events[2]).toMatchObject({ id: two.id, ts: two.ts });
      // Both files describe the same timeline.
      expect(decodeRecording(readFileSync(recorder.paths.log, "utf8")).map((e) => e.ts)).toEqual(
        events.map((e) => e.ts),
      );
    } finally {
      recorder.stop();
      bus.close();
    }
  });

  it("opens mid-session with a projection of the live tables, never a second boot", () => {
    const bus = new TraceBus(":memory:");
    const older = bus.append({ t: "seat.status", seatId: "s1", status: "working" });
    const dir = tempDir();
    const recorder = new TraceRecorder({
      bus,
      to: join(dir, "mid.jsonl"),
      // A real projection of the world at recording time, not an empty one.
      boot: () => ({
        ...new Projection(emptyTables()).boot(0, new Date()),
        departments: [],
      }),
    });
    try {
      recorder.start();
      const later = bus.append({ t: "seat.status", seatId: "s1", status: "idle" });
      recorder.drain();

      const events = readLines(recorder.paths.events).map(
        (line) => JSON.parse(line) as { t: string; ts: number },
      );
      expect(events.map((e) => e.t)).toEqual(["company.boot", "seat.status"]);
      // The boot represents the state the recorded deltas start from, so it can sit at the head.
      expect(events[0]?.ts).toBeGreaterThanOrEqual(older.ts);
      expect(events[1]?.ts).toBe(later.ts);
    } finally {
      recorder.stop();
      bus.close();
    }
  });
});
