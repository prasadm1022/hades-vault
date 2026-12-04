/**
 * The console's recording format (`hades-vault-dashboard/src/data/log.ts`), writer and reader.
 *
 * The dashboard replays a recording with `VITE_HADES_SOURCE=log` through this codec, not through
 * raw event objects: a header line, then one compact delta line per event. It drops `id`
 * (regenerated on read), stores `ts` as a delta, elides a repeated type, aliases the common keys
 * and back-references repeated strings. The format is deliberately duplicated here rather than
 * imported, so the runtime has no dependency on the dashboard and a change on either side is a
 * visible edit.
 *
 * `rate` is company-milliseconds per real millisecond. A live recording is 1: it replays in real
 * time. `startedAt` is the first event's `ts`, which the reader restores before adding deltas.
 */
import type { EventSource, TraceEvent } from "./events";

export const LOG_VERSION = 1;

export interface LogHeader {
  log: number;
  source: EventSource;
  /** company-ms per real-ms */
  rate: number;
  startedAt: number;
}

const ALIAS: Record<string, string> = {
  seatId: "A",
  deptId: "B",
  delta: "C",
  set: "D",
  status: "E",
  kind: "F",
  state: "G",
  seatIds: "H",
  ticketId: "I",
  away: "J",
  mood: "K",
  stress: "L",
  energy: "M",
  focus: "N",
  anger: "O",
  morale: "P",
  sight: "Q",
  hearing: "R",
  touch: "S",
  interoception: "T",
  social: "U",
  reason: "V",
  sense: "W",
  detail: "X",
  title: "Y",
  costUsd: "Z",
  hours: "AA",
  by: "AB",
  activity: "AC",
  tickets: "AD",
  cpu: "AE",
  cores: "AF",
  projectId: "AG",
  fromSeatId: "AH",
  toSeatId: "AI",
  note: "AJ",
  goalId: "AK",
  approvalId: "AL",
  reviewerId: "AM",
  assignee: "AN",
  reviewer: "AO",
  attempt: "AP",
  evidence: "AQ",
  subject: "AR",
  usd: "AS",
  party: "AT",
  confidence: "AU",
  source: "AV",
  text: "AW",
  icon: "AX",
  tool: "AY",
  target: "AZ",
  model: "BA",
  tokensIn: "BB",
  tokensOut: "BC",
  ms: "BD",
  outcome: "BE",
  summary: "BF",
  tier: "BG",
  teacher: "BH",
  run: "BI",
  ticket: "BJ",
  dim: "BK",
  amount: "BL",
  observedAt: "BM",
};

const UNALIAS: Record<string, string> = {};
for (const [key, alias] of Object.entries(ALIAS)) UNALIAS[alias] = key;

const FRACTIONAL = new Set([
  "mood",
  "stress",
  "energy",
  "focus",
  "anger",
  "morale",
  "sight",
  "hearing",
  "touch",
  "interoception",
  "social",
  "passRate",
  "progress",
  "heldOutPass",
  "teacherShare",
  "costPerRun",
  "util",
  "cpu",
  "load",
  "confidence",
  "amount",
]);

const SCALE = 10_000;
const MARK = "|";
const TOKEN = /^\d+$/;
const MIN_TABLE = 5;
const MAX_TABLE = 8192;

type Encoded = number | string | boolean | null | Encoded[] | { [key: string]: Encoded };

const KNOWN = new Set<string>([
  "company.boot",
  "seat.status",
  "ticket.created",
  "ticket.state",
  "ticket.assign",
  "turn.start",
  "turn.step",
  "tool.use",
  "run.completed",
  "handoff",
  "envelope.spend",
  "approval.created",
  "approval.resolved",
  "goal.progress",
  "seat.affect",
  "support",
  "ritual",
  "leave",
  "policy",
  "host.metrics",
  "fx",
]);

/**
 * Stateful because each line is encoded relative to the one before it. One codec per stream, on
 * the write side and on the read side.
 */
export class LogCodec {
  private lastTs = 0;
  private lastType: string | null = null;
  private seq = 0;
  private source: EventSource;
  private rate: number;
  private table: string[] = [];
  private index = new Map<string, number>();
  private compatible = true;

  constructor(source: EventSource = "vault", rate = 1, startTs = 0) {
    this.source = source;
    this.rate = rate;
    this.lastTs = startTs;
  }

  /** The first line of every recording. */
  header(startedAt = 0): string {
    const header: LogHeader = {
      log: LOG_VERSION,
      source: this.source,
      rate: this.rate,
      startedAt,
    };
    return JSON.stringify(header);
  }

  encode(e: TraceEvent): string {
    const dt = Math.round(e.ts - this.lastTs);
    this.lastTs = e.ts;
    const type = this.lastType === e.t ? null : e.t;
    this.lastType = e.t;

    const body: Record<string, Encoded> = {};
    for (const [key, raw] of Object.entries(e)) {
      if (key === "id" || key === "ts" || key === "t" || key === "source") continue;
      const value = this.write(key, raw);
      if (value !== undefined) body[ALIAS[key] ?? key] = value;
    }
    if (e.source !== this.source) body[ALIAS.source ?? "source"] = this.tableString(e.source);
    return JSON.stringify([dt, type, body]);
  }

  /** Null for header lines and for anything this build cannot read. */
  decode(line: string): TraceEvent | null {
    const trimmed = line.trim();
    if (!trimmed) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
    if (!Array.isArray(parsed)) {
      const head = parsed as Partial<LogHeader> | null;
      if (head && typeof head.log === "number") {
        if (head.log !== LOG_VERSION) {
          this.compatible = false;
          return null;
        }
        if (head.source) this.source = head.source;
        if (typeof head.rate === "number" && head.rate > 0) this.rate = head.rate;
        this.resetStream();
        if (typeof head.startedAt === "number") this.lastTs = head.startedAt;
        return null;
      }
      return null;
    }
    if (!this.compatible) return null;

    const [dt, type, body] = parsed as [number, string | null, Record<string, Encoded>];
    this.lastTs += Number(dt) || 0;
    if (type) this.lastType = type;
    const t = this.lastType;
    if (!t || !KNOWN.has(t)) return null;

    const out: Record<string, unknown> = {
      id: `log_${(this.seq += 1).toString(36)}`,
      ts: this.lastTs,
      source: this.source,
      t,
    };
    for (const [alias, value] of Object.entries(body ?? {})) {
      const key = UNALIAS[alias] ?? alias;
      out[key] = this.read(key, value);
    }
    return out as unknown as TraceEvent;
  }

  get rateMs(): number {
    return this.rate;
  }

  private resetStream(): void {
    this.lastTs = 0;
    this.lastType = null;
    this.table = [];
    this.index.clear();
  }

  private write(key: string, value: unknown): Encoded | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return undefined;
      if (FRACTIONAL.has(key)) return Math.round(value * SCALE);
      if (Number.isInteger(value)) return value;
      return Math.round(value * 1e6) / 1e6;
    }
    if (typeof value === "string") return this.tableString(value);
    if (typeof value === "boolean") return value;
    if (Array.isArray(value)) return value.map((item) => this.write(key, item) ?? null);
    const out: Record<string, Encoded> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const enc = this.write(k, v);
      if (enc !== undefined) out[ALIAS[k] ?? k] = enc;
    }
    return out;
  }

  private read(key: string, value: Encoded): unknown {
    if (typeof value === "number") return FRACTIONAL.has(key) ? value / SCALE : value;
    if (typeof value === "string") return this.untable(value);
    if (Array.isArray(value)) return value.map((item) => this.read(key, item));
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [alias, v] of Object.entries(value)) {
        const k = UNALIAS[alias] ?? alias;
        out[k] = this.read(k, v);
      }
      return out;
    }
    return value;
  }

  private tableString(s: string): string {
    const known = this.index.get(s);
    if (known !== undefined) return `${MARK}${known}`;
    if (s.length >= MIN_TABLE && this.table.length < MAX_TABLE) {
      this.index.set(s, this.table.length);
      this.table.push(s);
    }
    return s.startsWith(MARK) ? `${MARK}${s}` : s;
  }

  private untable(v: string): string {
    if (v.startsWith(MARK)) {
      const rest = v.slice(1);
      if (TOKEN.test(rest)) {
        const s = this.table[Number(rest)];
        return s ?? v;
      }
      v = rest;
    }
    if (v.length >= MIN_TABLE && this.table.length < MAX_TABLE && !this.index.has(v)) {
      this.index.set(v, this.table.length);
      this.table.push(v);
    }
    return v;
  }
}

/** Encode a whole recording: header first, then one line per event. */
export function encodeRecording(
  events: readonly TraceEvent[],
  source: EventSource = "vault",
  rate = 1,
): string {
  const start = events[0]?.ts ?? 0;
  const codec = new LogCodec(source, rate, start);
  const lines = [codec.header(start)];
  for (const e of events) lines.push(codec.encode(e));
  return `${lines.join("\n")}\n`;
}

/** Read a recording back. Header lines are consumed, unknown events skipped. */
export function decodeRecording(text: string): TraceEvent[] {
  const codec = new LogCodec();
  const events: TraceEvent[] = [];
  for (const line of text.split("\n")) {
    const e = codec.decode(line);
    if (e) events.push(e);
  }
  return events;
}
