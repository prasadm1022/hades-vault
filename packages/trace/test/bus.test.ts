import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TraceBus } from "../src/bus";

const dirs: string[] = [];
const tempDb = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "hades-trace-bus-"));
  dirs.push(dir);
  return join(dir, "trace.sqlite");
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("TraceBus", () => {
  it("appends with strictly increasing cursors and unique ids", () => {
    const bus = new TraceBus(":memory:");
    const first = bus.append({ t: "seat.status", seatId: "s1", status: "idle" });
    const second = bus.append({ t: "seat.status", seatId: "s1", status: "working" });
    const third = bus.append({ t: "ticket.state", ticketId: "t1", state: "done" });

    expect(second.ts).toBeGreaterThan(first.ts);
    expect(third.ts).toBeGreaterThan(second.ts);
    expect(first.id).not.toBe(second.id);
    expect(new Set([first.id, second.id, third.id]).size).toBe(3);
    expect(first.source).toBe("vault");
    expect(bus.head()).toBe(third.ts);
    bus.close();
  });

  it("returns only events after the cursor, oldest first", () => {
    const bus = new TraceBus(":memory:");
    const events = ["s0", "s1", "s2"].map((seatId) =>
      bus.append({ t: "seat.status", seatId, status: "idle" }),
    );
    const afterFirst = bus.readAfter(events[0]?.ts ?? 0);
    expect(afterFirst.map((e) => e.ts)).toEqual([events[1]?.ts, events[2]?.ts]);
    expect(bus.readAfter(events[2]?.ts ?? 0)).toEqual([]);
    bus.close();
  });

  it("reserve makes the next append strictly later, even in the same millisecond", () => {
    const bus = new TraceBus(":memory:");
    const reserved = bus.reserve(Date.now());
    expect(bus.floor()).toBe(reserved);
    const next = bus.append({ t: "fx", kind: "spark", x: 1, y: 1 });
    expect(next.ts).toBeGreaterThan(reserved);
    // A boot stamped at `reserved` would therefore not swallow the delta.
    expect(bus.readAfter(reserved)).toHaveLength(1);
    bus.close();
  });

  it("keeps the durable cursor (and the floor) across a reopen", () => {
    const path = tempDb();
    const first = new TraceBus(path);
    const last = first.append({ t: "seat.status", seatId: "s1", status: "idle" });
    const floor = first.reserve(last.ts + 5_000);
    first.close();

    const again = new TraceBus(path);
    expect(again.head()).toBe(last.ts);
    expect(again.floor()).toBe(floor);
    const next = again.append({ t: "seat.status", seatId: "s1", status: "working" });
    expect(next.ts).toBeGreaterThan(floor);
    again.close();
  });

  it("writes a batch atomically with one increasing cursor per event", () => {
    const bus = new TraceBus(":memory:");
    const out = bus.appendMany([
      { t: "seat.status", seatId: "s1", status: "idle" },
      { t: "seat.status", seatId: "s2", status: "idle" },
    ]);
    expect(out).toHaveLength(2);
    expect(out[1]?.ts).toBe((out[0]?.ts ?? 0) + 1);
    expect(bus.count()).toBe(2);
    bus.close();
  });

  it("refuses an event without a type", () => {
    const bus = new TraceBus(":memory:");
    const bad = { t: "" } as unknown as Parameters<typeof bus.append>[0];
    expect(() => bus.append(bad)).toThrow(/needs a type/);
    expect(bus.count()).toBe(0);
    bus.close();
  });
});
