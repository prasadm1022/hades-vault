// SPDX-License-Identifier: MIT
// Copyright (c) hades-vault contributors. Written from scratch for this repository.

import { canonicalJson, sha256Hex } from "@hades/schemas";
import { z } from "zod";
import type { PaperBroker } from "./broker";
import type { ReplayResult } from "./replay";
import { utcDay } from "./types";

/**
 * The paper clock counts clean paper trading days. It reads facts about each day and applies one
 * written definition. It never reads the wall clock: days are handed in, and each record can be
 * re-checked from its own facts, so a record that says "clean" cannot be forged by editing a flag.
 *
 * CLEAN DAY. A session day is clean when all of these hold:
 *   1. SESSION       the engine processed at least one market-data step that day (a day with no
 *                    data and no missing data is not a session and is not counted either way);
 *   2. GATE          no order reached the book without a receipt from the risk gate;
 *   3. DATA          no expected bar was missing from the feed that day;
 *   4. KILL          the kill switch did not fire that day;
 *   5. RECONCILED    the books matched an independent recomputation from the fills (cash, fees,
 *                    quantities and the equity identity) at the end of the day.
 * The daily loss halt, rejected orders and losing days are not failures: they are the limits
 * doing their job. A day with missing data and no steps is a failed session day, not a holiday.
 */

export const CLEAN_DAY_DEFINITION = [
  "a session day is clean when:",
  "1. the engine processed at least one market-data step that day;",
  "2. no order reached the book without a risk-gate receipt;",
  "3. no expected bar was missing from the feed;",
  "4. the kill switch did not fire;",
  "5. the books reconciled against the fills at the end of the day.",
  "The daily loss halt and rejected orders are limits working, not failures.",
].join(" ");

export type PaperClockErrorCode = "BAD_FACTS" | "DAY_ORDER";

export class PaperClockError extends Error {
  override name = "PaperClockError";
  readonly code: PaperClockErrorCode;
  constructor(code: PaperClockErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const Count = z.int().min(0).max(1_000_000_000);

export const PaperDayFactsSchema = z.strictObject({
  /** Session day, YYYY-MM-DD. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Market-data steps (bar closes) the engine processed that day. */
  steps: Count,
  /** Series with at least one expected bar missing that day. */
  dataGaps: Count,
  /** Orders that reached the book that day without a receipt from the risk gate. */
  riskGateBypasses: Count,
  /** Times the kill switch fired that day. */
  killEvents: Count,
  /** Whether the books reconciled against the fills at the end of the day. */
  reconciled: z.boolean(),
  /** What did not reconcile, shortest first (bounded). Free text from our own checks. */
  reconciliationProblems: z.array(z.string().max(300)).max(10).default([]),
});
export type PaperDayFacts = z.output<typeof PaperDayFactsSchema>;
export type PaperDayFactsInput = z.input<typeof PaperDayFactsSchema>;

export type CleanDayFailure =
  "NO_SESSION" | "DATA_GAP" | "RISK_GATE_BYPASS" | "KILL_EVENT" | "NOT_RECONCILED";

/** Which of the rules a day breaks, in a fixed order. Empty means clean. */
export function cleanDayFailures(f: PaperDayFacts): CleanDayFailure[] {
  const out: CleanDayFailure[] = [];
  if (f.steps === 0) out.push("NO_SESSION");
  if (f.dataGaps > 0) out.push("DATA_GAP");
  if (f.riskGateBypasses > 0) out.push("RISK_GATE_BYPASS");
  if (f.killEvents > 0) out.push("KILL_EVENT");
  if (!f.reconciled) out.push("NOT_RECONCILED");
  return out;
}

/** A day is a session when there was data or data was missing; anything else is not counted. */
export const isPaperSession = (f: PaperDayFacts): boolean => f.steps > 0 || f.dataGaps > 0;

export interface PaperDayRecord {
  readonly day: string;
  readonly facts: PaperDayFacts;
  readonly clean: boolean;
  readonly failures: readonly CleanDayFailure[];
  /** sha256 of the canonical JSON of day, facts, clean and failures. An evidence reference. */
  readonly digest: string;
}

function sealDay(facts: PaperDayFacts): PaperDayRecord {
  const failures = cleanDayFailures(facts);
  const body = { day: facts.day, facts, clean: failures.length === 0, failures };
  return Object.freeze({ ...body, digest: sha256Hex(canonicalJson(body)) });
}

/**
 * Check a record from its own facts: the flag, the failure list and the digest must all be what
 * the facts imply. Anyone can type `clean: true`; only the facts can make it so.
 */
export function verifyPaperDay(record: unknown): PaperDayRecord | undefined {
  if (record === null || typeof record !== "object") return undefined;
  const r = record as Record<string, unknown>;
  const facts = PaperDayFactsSchema.safeParse(r["facts"]);
  if (!facts.success || r["day"] !== facts.data.day) return undefined;
  const expected = sealDay(facts.data);
  return canonicalJson(r) === canonicalJson(expected) ? expected : undefined;
}

export interface PaperClockSummary {
  /** Session days recorded. */
  readonly days: number;
  readonly cleanDays: number;
  readonly uncleanDays: number;
  /** Consecutive clean session days ending at the latest recorded day. */
  readonly currentStreak: number;
  readonly longestStreak: number;
  readonly firstDay: string | null;
  readonly lastDay: string | null;
  /** First day of the current streak, or null when it is 0. */
  readonly streakStart: string | null;
  /** Hash over every record, in order. */
  readonly digest: string;
}

/** Summary of a list of records that have already been verified and are in ascending day order. */
export function summarizePaperDays(records: readonly PaperDayRecord[]): PaperClockSummary {
  let clean = 0;
  let longest = 0;
  let run = 0;
  let runStart: string | null = null;
  for (const r of records) {
    if (r.clean) {
      clean += 1;
      run += 1;
      if (run === 1) runStart = r.day;
      if (run > longest) longest = run;
    } else {
      run = 0;
      runStart = null;
    }
  }
  return Object.freeze({
    days: records.length,
    cleanDays: clean,
    uncleanDays: records.length - clean,
    currentStreak: run,
    longestStreak: longest,
    firstDay: records[0]?.day ?? null,
    lastDay: records[records.length - 1]?.day ?? null,
    streakStart: run > 0 ? runStart : null,
    digest: sha256Hex(canonicalJson(records.map((r) => r.digest))),
  });
}

/**
 * Append-only list of paper session days. Days go in ascending order, once; a day cannot be
 * re-recorded or taken back. It decides nothing about going live: `evaluateLiveGates` reads it.
 */
export class PaperClock {
  readonly #records: PaperDayRecord[] = [];
  #lastDay: string | undefined;

  /**
   * Record one day. Returns the record, or undefined for a day that is not a session (no data and
   * none missing). The day is still checked for order, so replaying a day twice is an error.
   */
  record(input: unknown): PaperDayRecord | undefined {
    const parsed = PaperDayFactsSchema.safeParse(input);
    if (!parsed.success) {
      throw new PaperClockError(
        "BAD_FACTS",
        `day facts: ${parsed.error.issues[0]?.path.join(".") || "value"}: ${parsed.error.issues[0]?.message ?? "invalid"}`,
      );
    }
    const facts = parsed.data;
    if (
      Number.isNaN(Date.parse(`${facts.day}T00:00:00Z`)) ||
      utcDay(new Date(`${facts.day}T00:00:00Z`).toISOString()) !== facts.day
    ) {
      throw new PaperClockError("BAD_FACTS", `day ${facts.day} is not a real calendar date`);
    }
    if (this.#lastDay !== undefined && facts.day <= this.#lastDay) {
      throw new PaperClockError(
        "DAY_ORDER",
        `day ${facts.day} is not after the last recorded day ${this.#lastDay}`,
      );
    }
    this.#lastDay = facts.day;
    if (!isPaperSession(facts)) return undefined;
    const rec = sealDay(facts);
    this.#records.push(rec);
    return rec;
  }

  recordAll(inputs: readonly unknown[]): readonly PaperDayRecord[] {
    return inputs.flatMap((i) => {
      const r = this.record(i);
      return r ? [r] : [];
    });
  }

  records(): readonly PaperDayRecord[] {
    return Object.freeze([...this.#records]);
  }

  summary(): PaperClockSummary {
    return summarizePaperDays(this.#records);
  }
}

// ---------------------------------------------------------------------------------------------
// Where the facts come from

/**
 * Facts for one day of a live paper broker, read at the end of that day. `bypassesBefore` is
 * `broker.gateBypasses()` as it stood at the end of the previous day, so only new ones count.
 */
export function observeBrokerDay(
  broker: PaperBroker,
  opts: { day: string; steps: number; dataGaps: number; bypassesBefore?: number },
): PaperDayFacts {
  const rec = broker.reconcile();
  return PaperDayFactsSchema.parse({
    day: opts.day,
    steps: opts.steps,
    dataGaps: opts.dataGaps,
    riskGateBypasses: Math.max(0, broker.gateBypasses() - (opts.bypassesBefore ?? 0)),
    killEvents: broker
      .events()
      .filter((e) => e.type === "kill" && (e.day ?? utcDay(e.ts)) === opts.day).length,
    reconciled: rec.ok,
    reconciliationProblems: rec.problems.slice(0, 10).map((p) => p.slice(0, 300)),
  });
}

/**
 * One facts record per day of a replay, including days when the feed was missing bars and the
 * engine saw nothing. A risk-gate bypass or a reconciliation failure is a property of the whole
 * run, so it is charged to every day of it: a run whose books cannot be trusted has no clean day.
 */
export function daysFromReplay(result: ReplayResult): PaperDayFacts[] {
  const first = utcDay(result.from);
  const last = utcDay(result.to);
  const steps = new Map<string, number>();
  for (const p of result.equity) steps.set(p.day, (steps.get(p.day) ?? 0) + 1);
  const kills = new Map<string, number>();
  for (const e of result.events) {
    if (e.type !== "kill") continue;
    const d = e.day ?? utcDay(e.ts);
    kills.set(d, (kills.get(d) ?? 0) + 1);
  }
  const gaps = new Map<string, number>();
  for (const q of result.dataQuality) {
    if (q.missingDaysTruncated) {
      throw new PaperClockError(
        "BAD_FACTS",
        `${q.symbol}: too many days with missing data to list; fix the feed first`,
      );
    }
    for (const d of q.missingDays) {
      if (d >= first && d <= last) gaps.set(d, (gaps.get(d) ?? 0) + 1);
    }
  }
  const days = [...new Set([...steps.keys(), ...gaps.keys()])].sort();
  return days.map((day) =>
    PaperDayFactsSchema.parse({
      day,
      steps: steps.get(day) ?? 0,
      dataGaps: gaps.get(day) ?? 0,
      riskGateBypasses: result.gateBypasses,
      killEvents: kills.get(day) ?? 0,
      reconciled: result.reconciliation.ok,
      reconciliationProblems: result.reconciliation.problems
        .slice(0, 10)
        .map((p) => p.slice(0, 300)),
    }),
  );
}
