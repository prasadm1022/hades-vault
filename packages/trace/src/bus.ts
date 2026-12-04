/**
 * The append-only trace log, shared by all four endpoints and by any process that runs work.
 *
 * One SQLite file (`<home>/trace.sqlite`) is the single ordered source of truth. A row is
 * `(seq, id, ts, t, data)`; `ts` is the console's cursor, so it is made strictly increasing inside
 * an IMMEDIATE transaction: two writers (the dashboard server and `hades run`) serialise on the
 * file, and the second one sees the first one's `MAX(ts)`. Nothing is ever updated or deleted.
 *
 * The log is deliberately not the audit chain. vaultd owns the hash-chained audit record of
 * decisions; this is the timeline the console animates. Losing the last few frames of a dashboard
 * on a power cut is acceptable (WAL, synchronous=NORMAL); losing an audit entry is not, and that
 * record lives elsewhere.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isTraceEvent, type TraceEvent, type TraceEventInput } from "./events";

export class TraceBusError extends Error {
  readonly code = "trace-bus";
}

const DEFAULT_LIMIT = 1_000;
const MAX_LIMIT = 10_000;

export class TraceBus {
  private readonly db: DatabaseSync;

  /** A file path, or ":memory:" for tests. */
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;",
    );
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS trace_events (
        seq  INTEGER PRIMARY KEY AUTOINCREMENT,
        id   TEXT NOT NULL UNIQUE,
        ts   INTEGER NOT NULL UNIQUE,
        t    TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS trace_events_ts ON trace_events (ts);
      CREATE TABLE IF NOT EXISTS trace_floor (id INTEGER PRIMARY KEY CHECK (id = 1), ts INTEGER NOT NULL);
    `);
  }

  /**
   * The timestamp a snapshot was served at, made durable before it is sent.
   *
   * The console sets its cursor to the boot event's `ts` and asks for everything after it. If an
   * event appended in the same millisecond carried that same `ts`, the client would skip it. The
   * floor is that promise: `reserve(boot.ts)` means every later append gets `ts > boot.ts`, even
   * from another process (the row is updated inside the same IMMEDIATE transaction appends use).
   */
  reserve(ts: number): number {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT ts FROM trace_floor WHERE id = 1").get() as
        { ts: number } | undefined;
      const floor = Math.max(Number(row?.ts ?? 0), Math.trunc(ts));
      this.db
        .prepare(
          "INSERT INTO trace_floor (id, ts) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET ts = excluded.ts",
        )
        .run(floor);
      this.db.exec("COMMIT");
      return floor;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /** The reserved floor, for diagnostics and tests. */
  floor(): number {
    const row = this.db.prepare("SELECT ts FROM trace_floor WHERE id = 1").get() as
      { ts: number } | undefined;
    return Number(row?.ts ?? 0);
  }

  /** The newest cursor, or 0 for a log that has never recorded anything. */
  head(): number {
    const row = this.db.prepare("SELECT MAX(ts) AS ts FROM trace_events").get() as
      { ts: number | null } | undefined;
    return Number(row?.ts ?? 0);
  }

  count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM trace_events").get() as
      { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /**
   * Append one event and return it with its assigned cursor.
   *
   * `ts` is the wall clock unless that would be at or before the previous event (a coarse clock, a
   * clock stepping backwards, or two events in the same millisecond), in which case it is the
   * previous cursor plus one. This is the whole ordering guarantee the console needs.
   */
  append(input: TraceEventInput): TraceEvent {
    return this.appendMany([input])[0] as TraceEvent;
  }

  /** Append a batch in one transaction: either every event lands with increasing cursors or none. */
  appendMany(inputs: readonly TraceEventInput[]): TraceEvent[] {
    if (inputs.length === 0) return [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT MAX(ts) AS ts FROM trace_events").get() as
        { ts: number | null } | undefined;
      const floorRow = this.db.prepare("SELECT ts FROM trace_floor WHERE id = 1").get() as
        { ts: number } | undefined;
      let last = Math.max(Number(row?.ts ?? 0), Number(floorRow?.ts ?? 0));
      const now = Date.now();
      const out: TraceEvent[] = [];
      const insert = this.db.prepare(
        "INSERT INTO trace_events (id, ts, t, data) VALUES (?, ?, ?, ?)",
      );
      for (const input of inputs) {
        if (typeof input.t !== "string" || input.t.length === 0) {
          throw new TraceBusError("a trace event needs a type");
        }
        last = now > last ? now : last + 1;
        const event = { ...input, id: `evt_${last.toString(36)}`, ts: last, source: "vault" };
        insert.run(event.id, event.ts, event.t, JSON.stringify(event));
        out.push(event as unknown as TraceEvent);
      }
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /**
   * Every event strictly after `cursor`, oldest first. The limit exists so a client that asks for
   * the whole history cannot make one response unbounded; the returned cursor is the last event's
   * `ts`, so the next call continues exactly where this one stopped.
   */
  readAfter(cursor: number, limit = DEFAULT_LIMIT): TraceEvent[] {
    const from = Number.isFinite(cursor) && cursor > 0 ? cursor : 0;
    const n = Math.min(Math.max(Math.trunc(limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
    const rows = this.db
      .prepare("SELECT data FROM trace_events WHERE ts > ? ORDER BY ts LIMIT ?")
      .all(from, n) as { data: string }[];
    return rows.flatMap((row) => {
      try {
        const parsed: unknown = JSON.parse(row.data);
        return isTraceEvent(parsed) ? [parsed] : [];
      } catch {
        return [];
      }
    });
  }

  /** The event at a cursor, if it is still in this log. Used by tests and diagnostics. */
  at(cursor: number): TraceEvent | undefined {
    const row = this.db.prepare("SELECT data FROM trace_events WHERE ts = ?").get(cursor) as
      { data: string } | undefined;
    if (!row) return undefined;
    try {
      const parsed: unknown = JSON.parse(row.data);
      return isTraceEvent(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  close(): void {
    this.db.close();
  }
}

/** Open (creating on first use) the dashboard's log for a Hades home. */
export const openTraceBus = (path: string): TraceBus => new TraceBus(path);
