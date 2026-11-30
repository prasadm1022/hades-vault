// SPDX-License-Identifier: MIT
// Copyright (c) hades-vault contributors. Written from scratch for this repository.

import { z } from "zod";
import { DecimalError, toUnits } from "./decimal";
import {
  InstrumentSpec,
  assertBarSane,
  canonicalTimestamp,
  resolveInstrument,
  utcDay,
  type Bar,
  type ResolvedInstrument,
} from "./types";

/**
 * Market data, read only as it was known at a moment.
 *
 * `MarketData` is the one door to prices. Its main call, `barsAsOf`, answers "what had closed by
 * this time", so a bar is never returned before it was knowable. The replay simulator hands a
 * strategy a `PointInTimeData` instead, which is a view fixed at the replay's current time: it
 * has no way to ask for later bars, and asking for them throws `LookAheadError`.
 *
 * A licensed point-in-time vendor feed would implement `MarketData` too. That is a separate,
 * externally blocked ticket; the only implementation here reads CSV text.
 */

export type MarketDataErrorCode =
  | "BAD_CONFIG"
  | "BAD_CSV"
  | "BAD_ROW"
  | "DUPLICATE_BAR"
  | "OUT_OF_ORDER"
  | "OFF_GRID"
  | "TOO_LARGE"
  | "UNKNOWN_SYMBOL";

/** Data that cannot be trusted is refused, with every problem found (up to a limit) listed. */
export class MarketDataError extends Error {
  override name = "MarketDataError";
  readonly code: MarketDataErrorCode;
  readonly problems: readonly string[];
  constructor(code: MarketDataErrorCode, message: string, problems: readonly string[] = []) {
    super(message);
    this.code = code;
    this.problems = problems;
  }
}

/** Something tried to read data from after the current replay time. */
export class LookAheadError extends Error {
  override name = "LookAheadError";
  readonly code = "LOOK_AHEAD" as const;
}

export interface DataGap {
  /** Open time of the first missing bar of this run. */
  readonly from: string;
  /** Open time of the last missing bar of this run. */
  readonly to: string;
  readonly missingBars: number;
}

export interface DataQuality {
  readonly symbol: string;
  readonly interval: string;
  readonly bars: number;
  /** Open time of the first bar and close time of the last, or null for no data. */
  readonly first: string | null;
  readonly last: string | null;
  /** Runs of expected bars that are not in the file. Weekends and listed holidays are not gaps. */
  readonly gaps: readonly DataGap[];
  readonly missingBars: number;
  /** UTC days on which at least one expected bar is missing, ascending. */
  readonly missingDays: readonly string[];
  /** True when more than MAX_MISSING_DAYS days were missing and the list stops early. */
  readonly missingDaysTruncated: boolean;
  /** No gaps. Structural problems never get this far: they throw. */
  readonly ok: boolean;
}

export interface MarketData {
  symbols(): readonly string[];
  instrument(symbol: string): ResolvedInstrument;
  /**
   * Bars whose close time is at or before `asOf`, oldest first; at most the `last` most recent.
   * Never returns a bar that had not closed by `asOf`.
   */
  barsAsOf(symbol: string, asOf: string, last?: number): readonly Bar[];
  /** Close times of every bar, ascending. Names no prices; the replayer builds its timeline from it. */
  closeTimes(symbol: string): readonly string[];
  quality(symbol: string): DataQuality;
}

/**
 * What a strategy sees: the bars that had closed at `asOf`, and nothing later. It holds the
 * provider in a private field and offers no call that takes the data beyond `asOf`.
 */
export class PointInTimeData {
  readonly #data: MarketData;
  readonly #asOf: string;
  readonly #onViolation: ((message: string) => void) | undefined;

  /**
   * `onViolation` is how the replayer learns that something asked for the future even if the
   * strategy caught the error. It is held privately, so a strategy cannot reach or silence it.
   */
  constructor(data: MarketData, asOf: string, onViolation?: (message: string) => void) {
    this.#data = data;
    this.#asOf = canonicalTimestamp(asOf, "asOf");
    this.#onViolation = onViolation;
  }

  /** The time of the replay step: the close of the latest bar a strategy may see. */
  get asOf(): string {
    return this.#asOf;
  }

  symbols(): readonly string[] {
    return this.#data.symbols();
  }

  instrument(symbol: string): ResolvedInstrument {
    return this.#data.instrument(symbol);
  }

  /** The most recent closed bar, or undefined before the first one closes. */
  latest(symbol: string): Bar | undefined {
    return this.#data.barsAsOf(symbol, this.#asOf, 1)[0];
  }

  /** Up to the `n` most recent closed bars, oldest first. */
  last(symbol: string, n: number): readonly Bar[] {
    return this.#data.barsAsOf(symbol, this.#asOf, n);
  }

  /**
   * Bars closed by `until`. Any `until` later than the replay time throws: the future is not
   * available to a strategy, whatever it asks for.
   */
  barsUntil(symbol: string, until: string, last?: number): readonly Bar[] {
    const t = canonicalTimestamp(until, "until");
    if (t > this.#asOf) {
      const why = `strategy asked for data as of ${t} but the replay is at ${this.#asOf}`;
      this.#onViolation?.(why);
      throw new LookAheadError(why);
    }
    return this.#data.barsAsOf(symbol, t, last);
  }
}

// ---------------------------------------------------------------------------------------------
// CSV provider

export const INTERVAL_MS = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
  "1d": 86_400_000,
} as const;
export type Interval = keyof typeof INTERVAL_MS;

const MAX_CSV_CHARS = 64 * 1024 * 1024;
const MAX_ROWS = 2_000_000;
const MAX_SLOTS = 20_000_000;
const MAX_PROBLEMS = 20;
const MAX_GAPS = 1_000;
export const MAX_MISSING_DAYS = 10_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const COLUMNS = ["timestamp", "open", "high", "low", "close", "volume"] as const;

export const CsvSeriesConfig = z.strictObject({
  instrument: InstrumentSpec,
  /** The CSV text itself. This package reads no files; the caller does, and passes the text. */
  csv: z.string().max(MAX_CSV_CHARS),
  /** Length of one bar. Every bar must open on a multiple of it from the first bar. */
  interval: z.enum(Object.keys(INTERVAL_MS) as [Interval, ...Interval[]]),
  /**
   * When bars are expected: "weekdays" skips UTC Saturday and Sunday, "always" expects every slot.
   * Daily bars default to weekdays, shorter bars to always.
   */
  sessions: z.enum(["weekdays", "always"]).optional(),
  /** UTC dates (YYYY-MM-DD) with no session, for example exchange holidays. */
  holidays: z.array(z.string().regex(DAY_RE)).max(2_000).optional(),
});
export type CsvSeriesConfig = z.input<typeof CsvSeriesConfig>;

interface Series {
  readonly inst: ResolvedInstrument;
  readonly bars: readonly Bar[];
  readonly closeTimes: readonly string[];
  readonly closeMs: readonly number[];
  readonly quality: DataQuality;
}

/** Split CSV text into rows of fields. Handles quotes, escaped quotes, CRLF and a BOM. */
function parseCsv(text: string): { fields: string[]; line: number }[] {
  const rows: { fields: string[]; line: number }[] = [];
  let field = "";
  let fields: string[] = [];
  let inQuotes = false;
  let line = 1;
  let rowLine = 1;
  let any = false;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const endRow = (): void => {
    if (any || fields.length > 0 || field.length > 0) {
      fields.push(field);
      rows.push({ fields, line: rowLine });
    }
    fields = [];
    field = "";
    any = false;
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i] as string;
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else inQuotes = false;
      } else {
        if (c === "\n") line += 1;
        field += c;
      }
    } else if (c === '"' && field.length === 0) {
      inQuotes = true;
      any = true;
    } else if (c === ",") {
      fields.push(field);
      field = "";
      any = true;
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i += 1;
      endRow();
      line += 1;
      rowLine = line;
    } else {
      field += c;
      any = true;
    }
  }
  if (inQuotes) throw new MarketDataError("BAD_CSV", "unterminated quote in the CSV");
  endRow();
  return rows;
}

const iso = (ms: number): string => new Date(ms).toISOString();

function buildSeries(config: z.output<typeof CsvSeriesConfig>): Series {
  const inst = resolveInstrument(config.instrument);
  const intervalMs = INTERVAL_MS[config.interval];
  const rows = parseCsv(config.csv);
  const header = rows.shift();
  if (!header) throw new MarketDataError("BAD_CSV", `${inst.symbol}: the CSV is empty`);
  const names = header.fields.map((f) => f.trim().toLowerCase());
  const index = new Map<string, number>();
  names.forEach((n, i) => index.set(n, index.get(n) === undefined ? i : -1));
  const missing = COLUMNS.filter((c) => (index.get(c) ?? -1) < 0);
  if (missing.length > 0 || names.length !== COLUMNS.length) {
    throw new MarketDataError(
      "BAD_CSV",
      `${inst.symbol}: header must be exactly ${COLUMNS.join(",")} (any order, no repeats or extra columns)`,
    );
  }
  if (rows.length > MAX_ROWS) {
    throw new MarketDataError("TOO_LARGE", `${inst.symbol}: more than ${MAX_ROWS} rows`);
  }
  const col = (name: (typeof COLUMNS)[number]): number => index.get(name) as number;

  const problems: string[] = [];
  let firstCode: MarketDataErrorCode | undefined;
  /** Remember a problem (the first MAX_PROBLEMS of them) and the code of the first one. */
  const flag = (code: MarketDataErrorCode, msg: string): void => {
    if (problems.length < MAX_PROBLEMS) problems.push(msg);
    firstCode ??= code;
  };

  const bars: Bar[] = [];
  const lines: number[] = [];
  for (const row of rows) {
    if (row.fields.length !== COLUMNS.length) {
      flag(
        "BAD_ROW",
        `line ${row.line}: expected ${COLUMNS.length} fields, found ${row.fields.length}`,
      );
      continue;
    }
    try {
      const ts = canonicalTimestamp((row.fields[col("timestamp")] as string).trim(), "timestamp");
      const bar: Bar = {
        ts,
        closeTs: iso(Date.parse(ts) + intervalMs),
        open: toUnits(row.fields[col("open")], inst.priceScale, "open"),
        high: toUnits(row.fields[col("high")], inst.priceScale, "high"),
        low: toUnits(row.fields[col("low")], inst.priceScale, "low"),
        close: toUnits(row.fields[col("close")], inst.priceScale, "close"),
        volume: toUnits(row.fields[col("volume")], inst.qtyScale, "volume"),
      };
      assertBarSane(bar, inst.symbol);
      for (const [name, p] of [
        ["open", bar.open],
        ["high", bar.high],
        ["low", bar.low],
        ["close", bar.close],
      ] as const) {
        if (p % inst.tickUnits !== 0n) {
          throw new DecimalError(`${name} is not a multiple of the tick size ${inst.tickSize}`);
        }
      }
      bars.push(Object.freeze(bar));
      lines.push(row.line);
    } catch (e) {
      flag("BAD_ROW", `line ${row.line}: ${e instanceof Error ? e.message : "unreadable row"}`);
    }
  }
  if (firstCode !== undefined) {
    throw new MarketDataError(
      firstCode,
      `${inst.symbol}: the CSV has bad rows, first: ${problems[0]}`,
      problems,
    );
  }

  if (bars.length === 0) {
    throw new MarketDataError("BAD_CSV", `${inst.symbol}: the CSV has a header but no bars`);
  }

  // Order, duplicates and the bar grid. All of them are refused, and all are listed.
  const first = bars[0];
  const openMs = bars.map((b) => Date.parse(b.ts));
  for (let i = 1; i < bars.length; i++) {
    const prev = bars[i - 1] as Bar;
    const b = bars[i] as Bar;
    if (b.ts === prev.ts) flag("DUPLICATE_BAR", `line ${lines[i]}: duplicate bar for ${b.ts}`);
    else if (b.ts < prev.ts)
      flag("OUT_OF_ORDER", `line ${lines[i]}: ${b.ts} comes after ${prev.ts}`);
  }
  if (first) {
    const t0 = openMs[0] as number;
    for (let i = 1; i < bars.length; i++) {
      const b = bars[i] as Bar;
      if (((openMs[i] as number) - t0) % intervalMs !== 0) {
        flag(
          "OFF_GRID",
          `line ${lines[i]}: ${b.ts} is not on the ${config.interval} grid of the first bar`,
        );
      }
    }
  }
  if (firstCode !== undefined) {
    throw new MarketDataError(
      firstCode,
      `${inst.symbol}: the bars are not a clean series, first: ${problems[0]}`,
      problems,
    );
  }

  // Gaps: expected bars that are not there.
  const sessions = config.sessions ?? (config.interval === "1d" ? "weekdays" : "always");
  const holidays = new Set(config.holidays ?? []);
  const isSession = (ms: number): boolean => {
    const d = new Date(ms);
    if (sessions === "weekdays" && (d.getUTCDay() === 0 || d.getUTCDay() === 6)) return false;
    return !holidays.has(d.toISOString().slice(0, 10));
  };
  const gaps: DataGap[] = [];
  const missingDays = new Set<string>();
  let missingBars = 0;
  let missingDaysTruncated = false;
  const last = bars[bars.length - 1];
  if (first && last) {
    const t0 = openMs[0] as number;
    const t1 = openMs[openMs.length - 1] as number;
    if ((t1 - t0) / intervalMs > MAX_SLOTS) {
      throw new MarketDataError("TOO_LARGE", `${inst.symbol}: the series spans too many bar slots`);
    }
    let i = 0;
    let run: { from: number; to: number; n: number } | undefined;
    for (let t = t0; t <= t1; t += intervalMs) {
      if (openMs[i] === t) {
        i += 1;
        if (run) {
          if (gaps.length < MAX_GAPS) {
            gaps.push({ from: iso(run.from), to: iso(run.to), missingBars: run.n });
          }
          run = undefined;
        }
        continue;
      }
      if (!isSession(t)) continue;
      missingBars += 1;
      run = run ? { from: run.from, to: t, n: run.n + 1 } : { from: t, to: t, n: 1 };
      const day = utcDay(iso(t));
      if (!missingDays.has(day)) {
        if (missingDays.size < MAX_MISSING_DAYS) missingDays.add(day);
        else missingDaysTruncated = true;
      }
    }
  }
  const quality: DataQuality = Object.freeze({
    symbol: inst.symbol,
    interval: config.interval,
    bars: bars.length,
    first: first ? first.ts : null,
    last: last ? last.closeTs : null,
    gaps: Object.freeze(gaps),
    missingBars,
    missingDays: Object.freeze([...missingDays].sort()),
    missingDaysTruncated,
    ok: missingBars === 0,
  });
  const closeTimes = Object.freeze(bars.map((b) => b.closeTs));
  return {
    inst,
    bars: Object.freeze(bars),
    closeTimes,
    closeMs: Object.freeze(closeTimes.map((c) => Date.parse(c))),
    quality,
  };
}

/**
 * Market data from CSV text: columns `timestamp,open,high,low,close,volume` in any order, prices
 * and volume as plain decimals within the instrument's tick and lot scales. Duplicate bars, bars
 * out of order, bars off the interval grid and bad numbers are refused; missing bars are reported
 * as gaps in `quality()` and the replay refuses to run over them unless told to.
 *
 * Everything it hands out is frozen, so a strategy cannot rewrite the history it reads.
 */
export class CsvMarketData implements MarketData {
  readonly #series = new Map<string, Series>();

  constructor(configs: readonly unknown[]) {
    if (!Array.isArray(configs) || configs.length === 0) {
      throw new MarketDataError("BAD_CONFIG", "give at least one series");
    }
    for (const c of configs) {
      const parsed = CsvSeriesConfig.safeParse(c);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new MarketDataError(
          "BAD_CONFIG",
          `series config: ${issue?.path.join(".") || "value"}: ${issue?.message ?? "invalid"}`,
        );
      }
      const s = buildSeries(parsed.data);
      if (this.#series.has(s.inst.symbol)) {
        throw new MarketDataError("BAD_CONFIG", `${s.inst.symbol} appears twice`);
      }
      this.#series.set(s.inst.symbol, s);
    }
  }

  #get(symbol: string): Series {
    const s = this.#series.get(symbol);
    if (!s) throw new MarketDataError("UNKNOWN_SYMBOL", `no data for ${symbol}`);
    return s;
  }

  symbols(): readonly string[] {
    return [...this.#series.keys()].sort();
  }

  instrument(symbol: string): ResolvedInstrument {
    return this.#get(symbol).inst;
  }

  barsAsOf(symbol: string, asOf: string, last?: number): readonly Bar[] {
    const s = this.#get(symbol);
    if (last !== undefined && (!Number.isInteger(last) || last < 0)) {
      throw new RangeError("last must be a non-negative integer");
    }
    const t = Date.parse(canonicalTimestamp(asOf, "asOf"));
    // Binary search: how many bars had closed by t.
    let lo = 0;
    let hi = s.closeMs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((s.closeMs[mid] as number) <= t) lo = mid + 1;
      else hi = mid;
    }
    const from = last === undefined ? 0 : Math.max(0, lo - last);
    return Object.freeze(s.bars.slice(from, lo));
  }

  closeTimes(symbol: string): readonly string[] {
    return this.#get(symbol).closeTimes;
  }

  quality(symbol: string): DataQuality {
    return this.#get(symbol).quality;
  }
}
