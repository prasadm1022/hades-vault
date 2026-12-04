import { afterEach, describe, expect, it } from "vitest";
import type { ApprovalCard } from "@hades/schemas";
import { TraceBus } from "../src/bus";
import { createTraceApp, listenTrace, type ListeningTrace } from "../src/server";
import type { CompanyBoot, TraceEvent } from "../src/events";
import type { OrgTables } from "../src/projection";
import { approvalCard, busyTables } from "./fixtures";

interface Harness {
  bus: TraceBus;
  tables: OrgTables;
  listening: ListeningTrace;
  boot: CompanyBoot;
  get(path: string, headers?: Record<string, string>): Promise<Response>;
}

const open: Harness[] = [];

afterEach(async () => {
  for (const h of open.splice(0)) {
    await h.listening.close();
    h.bus.close();
  }
});

const bootOf = async (h: Harness): Promise<CompanyBoot> => {
  const res = await h.get("/v1/trace/snapshot");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("application/json");
  return (await res.json()) as CompanyBoot;
};

async function setup(
  o: {
    approvals?: { list(filter?: { status?: string }): Promise<ApprovalCard[]> };
    decide?: (
      id: string,
      input: { decision: "approve" | "deny"; by: string; stepUp?: unknown },
    ) => Promise<ApprovalCard>;
    killAll?: (reason: string) => Promise<void>;
    passphrase?: string;
  } = {},
): Promise<Harness> {
  const bus = new TraceBus(":memory:");
  const tables = busyTables();
  const { passphrase, ...rest } = o;
  const app = createTraceApp({
    bus,
    tables: () => tables,
    now: () => new Date("2026-12-03T12:00:00.000Z"),
    approver: "ceo",
    startWatching: false,
    ...rest,
    ...(passphrase ? { passphrase: () => passphrase } : {}),
    deptOfSeat: (seatId) => {
      const employee_ = tables.employees.find((e) => e.id === seatId);
      if (!employee_) return undefined;
      return employee_.department === "software-development" ? "dev" : "exec";
    },
  });
  const listening = await listenTrace(app, { port: 0 });
  const h: Harness = {
    bus,
    tables,
    listening,
    get: (path, headers) => fetch(`${listening.origin}${path}`, headers ? { headers } : {}),
    boot: undefined as unknown as CompanyBoot,
  };
  h.boot = await bootOf(h);
  open.push(h);
  return h;
}

interface Stream {
  next(ms?: number): Promise<TraceEvent>;
  close(): void;
}

async function openStream(url: string, headers: Record<string, string> = {}): Promise<Stream> {
  const controller = new AbortController();
  const res = await fetch(url, { headers, signal: controller.signal });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  expect(res.headers.get("x-accel-buffering")).toBe("no");
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const queue: TraceEvent[] = [];
  let buffer = "";
  let ended = false;
  let wake: (() => void) | undefined;
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cut = buffer.indexOf("\n\n");
        while (cut >= 0) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const data = block
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trimStart())
            .join("\n");
          if (data) queue.push(JSON.parse(data) as TraceEvent);
          cut = buffer.indexOf("\n\n");
        }
        wake?.();
        wake = undefined;
      }
    } catch {
      // aborted
    }
    ended = true;
    wake?.();
    wake = undefined;
  })();
  const next = async (ms = 3_000): Promise<TraceEvent> => {
    const until = Date.now() + ms;
    while (queue.length === 0) {
      if (ended) throw new Error("the stream ended");
      if (Date.now() > until) throw new Error("timed out waiting for a stream event");
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(resolve, 25);
      });
    }
    return queue.shift() as TraceEvent;
  };
  return { next, close: () => controller.abort() };
}

describe("trace endpoints", () => {
  it("serves the boot as one company.boot event, stamped with a reserved cursor", async () => {
    const h = await setup();
    expect(h.boot.t).toBe("company.boot");
    expect(h.boot.source).toBe("vault");
    expect(h.boot.id.startsWith("boot_")).toBe(true);
    expect(h.boot.ts).toBe(h.bus.floor());
    expect(h.boot.departments).toHaveLength(13);
    expect(h.boot.seats.map((s) => s.id)).toEqual(["emp_dev", "emp_qa"]);
    for (const key of [
      "goals",
      "projects",
      "tickets",
      "envelopes",
      "taskTypes",
      "daily",
    ] as const) {
      expect(Array.isArray(h.boot[key])).toBe(true);
    }
    // The empty company is a valid boot too.
    h.tables.employees = [];
    h.tables.goals = [];
    const empty = await bootOf(h);
    expect(empty.departments).toHaveLength(13);
    expect(empty.seats).toEqual([]);
    expect(empty.goals).toEqual([]);
  });

  it("streams a delta with the bus cursor as its id, then honours Last-Event-ID", async () => {
    const h = await setup();
    const after = h.boot.ts;
    const stream = await openStream(`${h.listening.origin}/v1/trace/stream?after=${after}`);
    try {
      const delta = h.bus.append({
        t: "seat.status",
        seatId: "emp_dev",
        status: "reviewing",
        activity: "reviewing",
      });
      const first = await stream.next();
      expect(first.ts).toBe(delta.ts);
      expect(first).toMatchObject({ t: "seat.status", seatId: "emp_dev", status: "reviewing" });

      // A reconnect from the last seen cursor must not re-deliver it.
      stream.close();
      const again = await openStream(`${h.listening.origin}/v1/trace/stream`, {
        "Last-Event-ID": String(first.ts),
      });
      try {
        const later = h.bus.append({ t: "seat.status", seatId: "emp_qa", status: "working" });
        const next = await again.next();
        expect(next.ts).toBe(later.ts);
        expect(next).toMatchObject({ seatId: "emp_qa", status: "working" });
      } finally {
        again.close();
      }
    } finally {
      stream.close();
    }
  });

  it("batches the same events for the polling fallback, without duplicates", async () => {
    const h = await setup();
    const a = h.bus.append({ t: "seat.status", seatId: "emp_dev", status: "idle" });
    const b = h.bus.append({ t: "ticket.state", ticketId: "ticket_1", state: "done" });
    const first = (await (await h.get(`/v1/trace/events?after=${h.boot.ts}`)).json()) as {
      events: TraceEvent[];
      cursor: number;
    };
    expect(first.events.map((e) => e.ts)).toEqual([a.ts, b.ts]);
    expect(first.cursor).toBe(b.ts);
    const second = (await (await h.get(`/v1/trace/events?after=${first.cursor}`)).json()) as {
      events: TraceEvent[];
      cursor: number;
    };
    expect(second.events).toEqual([]);
    expect(second.cursor).toBe(b.ts);
  });

  it("echoes nudge and comfort as data on the stream", async () => {
    const h = await setup();
    const nudge = await fetch(`${h.listening.origin}/v1/operator/nudge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seatId: "emp_dev" }),
    });
    expect(nudge.status).toBe(200);
    const comfort = await fetch(`${h.listening.origin}/v1/operator/comfort`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seatId: "emp_qa" }),
    });
    expect(comfort.status).toBe(200);

    const feed = (await (await h.get(`/v1/trace/events?after=${h.boot.ts}`)).json()) as {
      events: TraceEvent[];
    };
    const affect = feed.events.filter((e) => e.t === "seat.affect");
    expect(affect.map((e) => (e as { seatId: string }).seatId)).toEqual(["emp_dev", "emp_qa"]);
    expect(feed.events.some((e) => e.t === "fx" && (e as { kind: string }).kind === "spark")).toBe(
      true,
    );
    // Bad ids and removed actions are refused, never silently accepted.
    expect(
      (
        await fetch(`${h.listening.origin}/v1/operator/nudge`, {
          method: "POST",
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(400);
    for (const action of ["pause", "speed"]) {
      const res = await fetch(`${h.listening.origin}/v1/operator/${action}`, {
        method: "POST",
        body: "{}",
      });
      expect(res.status).toBe(404);
    }
  });

  it("halts through the vault and paints every occupied seat blocked", async () => {
    const reasons: string[] = [];
    const h = await setup({
      killAll: async (reason) => {
        reasons.push(reason);
      },
    });
    const res = await fetch(`${h.listening.origin}/v1/operator/halt`, {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(202);
    expect(reasons).toHaveLength(1);
    expect(h.listening.app.watcher.isHalted()).toBe(true);

    const after = (await (await h.get(`/v1/trace/events?after=${h.boot.ts}`)).json()) as {
      events: TraceEvent[];
    };
    expect(after.events.some((e) => e.t === "fx" && (e as { kind: string }).kind === "alert")).toBe(
      true,
    );
    const halted = await bootOf(h);
    const dev = halted.seats.find((s) => s.id === "emp_dev");
    expect(dev).toMatchObject({ status: "blocked", activity: "company halted" });
    // Idle seats stay idle: a halt is not a second, invented status.
    expect(halted.seats.find((s) => s.id === "emp_qa")?.status).toBe("idle");
  });

  it("replays a waiting card at boot and echoes a decision from the dashboard", async () => {
    const card = approvalCard();
    const decided: string[] = [];
    const h = await setup({
      approvals: { list: async () => [card] },
      decide: async (id, input) => {
        decided.push(`${id}:${input.decision}:${input.by}`);
        expect(input.stepUp).toMatchObject({ method: "passphrase" });
        return approvalCard({ status: "approved", decidedBy: "user" });
      },
      passphrase: "correct horse",
    });
    const feed = (await (await h.get(`/v1/trace/events?after=${h.boot.ts}`)).json()) as {
      events: TraceEvent[];
      cursor: number;
    };
    expect(feed.events.some((e) => e.t === "approval.created")).toBe(true);

    const res = await fetch(`${h.listening.origin}/v1/operator/approval`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ approvalId: "card_1", state: "approved" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, state: "approved" });
    expect(decided).toEqual(["card_1:approve:ceo"]);

    const tail = (await (await h.get(`/v1/trace/events?after=${feed.cursor}`)).json()) as {
      events: TraceEvent[];
    };
    expect(
      tail.events.some(
        (e) => e.t === "approval.resolved" && (e as { state: string }).state === "approved",
      ),
    ).toBe(true);
  });

  it("refuses an approval from the dashboard when the passphrase was not provided", async () => {
    const h = await setup({
      approvals: { list: async () => [] },
      decide: async () => approvalCard({ status: "approved" }),
    });
    const res = await fetch(`${h.listening.origin}/v1/operator/approval`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ approvalId: "card_1", state: "approved" }),
    });
    expect(res.status).toBe(403);
  });

  it("allows the dashboard origin, Authorization and Last-Event-ID", async () => {
    const h = await setup();
    const res = await fetch(`${h.listening.origin}/v1/trace/snapshot`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5210",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization,last-event-id",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5210");
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
    expect(res.headers.get("access-control-allow-headers")?.toLowerCase()).toContain(
      "last-event-id",
    );
    // A foreign origin is not granted.
    const other = await fetch(`${h.listening.origin}/v1/trace/snapshot`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    });
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("binds a real port and reports it", async () => {
    const h = await setup();
    expect(h.listening.port).toBeGreaterThan(0);
    expect(h.listening.origin).toBe(`http://127.0.0.1:${h.listening.port}`);
  });
});
