/**
 * Record the live timeline as the console's replay format.
 *
 * Two files are written from the same tail of the bus:
 *
 *   <to>            the dashboard's NDJSON: one header line, then one compact delta per event,
 *                   read by `VITE_HADES_SOURCE=log` and `VITE_LOG_URL=<to>`
 *   <to minus .jsonl>.events.jsonl
 *                   plain JSONL, one `TraceEvent` per line, for inspecting or diffing a recording
 *
 * The first event is always a `company.boot` projected from the live tables when recording starts,
 * so a recording replays even when it begins in the middle of a session (the console has no world
 * until it is booted). Everything after it is copied from the bus in `ts` order, which the bus has
 * already made strictly increasing.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CompanyBoot, TraceEvent } from "./events";
import type { TraceBus } from "./bus";
import { LogCodec } from "./logcodec";

export interface RecordingPaths {
  /** The codec file the console replays. */
  log: string;
  /** One raw `TraceEvent` per line. */
  events: string;
}

export interface RecorderDeps {
  bus: TraceBus;
  /** Where to write the replay file. The raw file is derived from it. */
  to: string;
  /** The world the recording starts in. Called once, when recording starts. */
  boot: () => CompanyBoot;
  /** How often the bus is tailed. Default 250 ms. */
  pollMs?: number;
  now?: () => Date;
  /** Company-ms per real-ms in the header. A live recording is 1. */
  rate?: number;
}

const rawPathFor = (log: string): string =>
  log.endsWith(".jsonl") ? `${log.slice(0, -".jsonl".length)}.events.jsonl` : `${log}.events.jsonl`;

export class TraceRecorder {
  readonly paths: RecordingPaths;
  private readonly bus: TraceBus;
  private readonly deps: RecorderDeps;
  private readonly now: () => Date;
  private codec: LogCodec;
  private cursor = 0;
  private lastTs = 0;
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(deps: RecorderDeps) {
    this.deps = deps;
    this.bus = deps.bus;
    this.now = deps.now ?? (() => new Date());
    this.paths = { log: deps.to, events: rawPathFor(deps.to) };
    this.codec = new LogCodec("vault", deps.rate ?? 1, 0);
  }

  /**
   * Write the boot, then tail the bus. The boot's cursor is the newest one on record (or now),
   * never later than the first delta, so the file is non-decreasing from the first line.
   */
  start(): void {
    if (this.running) return;
    const boot = this.deps.boot();
    const head = this.bus.head();
    const ts = Math.max(head, this.now().getTime() - 1);
    const start: TraceEvent = { ...boot, id: `boot_${ts.toString(36)}`, ts, source: "vault" };
    this.cursor = head;
    this.lastTs = ts;
    this.codec = new LogCodec("vault", this.deps.rate ?? 1, ts);
    mkdirSync(dirname(this.paths.log), { recursive: true, mode: 0o700 });
    writeFileSync(this.paths.log, `${this.codec.header(ts)}\n`, { mode: 0o600 });
    writeFileSync(this.paths.events, JSON.stringify(start) + "\n", { mode: 0o600 });
    appendFileSync(this.paths.log, `${this.codec.encode(start)}\n`);
    this.running = true;
    const every = this.deps.pollMs ?? 250;
    this.timer = setInterval(() => this.drain(), every);
    this.timer.unref?.();
  }

  /** Copy everything new from the bus. Public so a test (or a check) can force a pass. */
  drain(): number {
    if (!this.running) return 0;
    let written = 0;
    for (;;) {
      const batch = this.bus.readAfter(this.cursor, 1_000);
      if (batch.length === 0) break;
      for (const e of batch) {
        this.cursor = Math.max(this.cursor, e.ts);
        if (e.ts < this.lastTs) continue; // already-recorded history or a replayed boot
        this.lastTs = e.ts;
        appendFileSync(this.paths.log, `${this.codec.encode(e)}\n`);
        appendFileSync(this.paths.events, JSON.stringify(e) + "\n");
        written += 1;
      }
      if (batch.length < 1_000) break;
    }
    return written;
  }

  stop(): void {
    if (!this.running) return;
    this.drain();
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
