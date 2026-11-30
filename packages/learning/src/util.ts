import {
  newId,
  type ClockPort,
  type IdPort,
  type ProviderResponse,
  type Trace,
} from "@hades/schemas";

/** Redacts secrets from text. The vault's scrubber is passed in by the caller; this package never sees a secret value. */
export type Scrub = (text: string) => string;

export const systemClock: ClockPort = { now: () => new Date() };
export const systemIds: IdPort = { next: (prefix) => newId(prefix) };

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;

export const addMs = (isoTs: string, ms: number): string =>
  new Date(Date.parse(isoTs) + ms).toISOString();

export const clip = (s: string, max: number): string =>
  s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;

/** Apply a scrubber to every string in a JSON-like value, keys included. Fails closed past a depth limit. */
export function scrubDeep(v: unknown, scrub: Scrub, depth = 0): unknown {
  if (depth > 32) return "[depth limit]";
  if (typeof v === "string") return scrub(v);
  if (Array.isArray(v)) return v.map((x) => scrubDeep(x, scrub, depth + 1));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[scrub(k)] = scrubDeep(x, scrub, depth + 1);
    return out;
  }
  return v;
}

/** True when the scrubber would change the text, so the text still holds something it redacts. */
export const failsScrubber = (text: string, scrub: Scrub): boolean => {
  try {
    return scrub(text) !== text;
  } catch {
    return true;
  }
};

/** Longest common subsequence length. Sequences here are short (tool names per run). */
export function lcsLength<T>(a: readonly T[], b: readonly T[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  let prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      cur[j] =
        a[i - 1] === b[j - 1] ? (prev[j - 1] ?? 0) + 1 : Math.max(prev[j] ?? 0, cur[j - 1] ?? 0);
    }
    prev = cur;
  }
  return prev[b.length] ?? 0;
}

/** Dice-style similarity of two sequences in [0, 1]; two empty sequences are identical. */
export function sequenceSimilarity<T>(a: readonly T[], b: readonly T[]): number {
  if (a.length + b.length === 0) return 1;
  return (2 * lcsLength(a, b)) / (a.length + b.length);
}

/**
 * Tool names of a trace in order, with runs of the same tool collapsed to one entry, so "read, read,
 * read, edit" and "read, edit" have the same signature. Approvals and notes are not part of it.
 */
export function stepSignature(trace: Pick<Trace, "steps">): string[] {
  const out: string[] = [];
  for (const s of trace.steps) {
    if (s.type !== "tool" || !s.tool) continue;
    if (out[out.length - 1] !== s.tool) out.push(s.tool);
  }
  return out;
}

/** `passed / total >= bp / 10000` in integers, so a rate that is exactly on a threshold is not lost to rounding. */
export const rateAtLeast = (passed: number, total: number, bp: number): boolean =>
  total > 0 && passed * 10_000 >= bp * total;

/** Basis points of num/den, 0 when den is 0. */
export const bpOf = (num: number, den: number): number =>
  den > 0 ? Math.round((num * 10_000) / den) : 0;

/** "83.3%" from basis points, without floating point formatting surprises. */
export const formatBp = (bp: number): string => {
  const sign = bp < 0 ? "-" : "";
  const abs = Math.abs(bp);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100)
    .padStart(2, "0")
    .slice(0, 1)}%`;
};

/** USD micro-dollars as "$1.234567" using bigint arithmetic (money is never a float). */
export const formatUsdMicros = (micros: bigint | number | string): string => {
  const v = BigInt(micros);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = abs / 1_000_000n;
  const frac = String(abs % 1_000_000n).padStart(6, "0");
  return `${neg ? "-" : ""}$${whole}.${frac}`;
};

/** ISO week key such as "2026-W48" (UTC, Monday start), used for weekly volume caps. */
export function isoWeekKey(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(t.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((t.getTime() - yearStart) / DAY_MS + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export const uniq = <T>(xs: readonly T[]): T[] => [...new Set(xs)];

/** The text blocks of a model response, joined. Tool-use blocks are ignored. */
export const textOf = (res: ProviderResponse): string =>
  res.message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");

/** The first JSON object in model output, allowing one fenced block. Throws when there is none. Model output is data: callers validate the result. */
export function parseJsonObject(text: string): unknown {
  const fence = /```(?:json)?\s*\n([\s\S]*?)\n?```/.exec(text);
  const body = (fence?.[1] ?? text).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object in model output");
  return JSON.parse(body.slice(start, end + 1));
}
