/**
 * The scrubber: removes secrets from any text before it is logged, traced, audited or shown to
 * a model. Two layers, applied together:
 *
 * 1. Exact match of every secret value the vault holds (`track`), in raw, base64, base64url,
 *    URL-encoded, hex and JSON-escaped forms, matched over a whitespace-and-invisible-character
 *    "squeezed" view so a value split across spaces or lines is still found. This is the
 *    guarantee. One Aho-Corasick automaton covers every variant of every secret, so a scan costs
 *    the same per character whether the vault holds one secret or a thousand.
 * 2. Shape rules (`rules.ts`) for secrets the vault does not hold: vendor tokens, private keys,
 *    JWTs, credentials in URLs, `password = ...`. Best effort.
 *
 * Properties the tests pin down:
 * - Output marks what was removed as `[REDACTED:<rule>]` and leaves the rest of the text alone.
 * - Idempotent: `scrub(scrub(x)) === scrub(x)`. Existing markers are opaque barriers (nothing
 *   matches inside or across one; only markers with an id this scrubber writes count, so a
 *   lookalike cannot hide a value) and the scan repeats until the text stops changing, so a
 *   token that only becomes visible once its neighbour is replaced is still caught. If that does
 *   not settle within `MAX_PASSES`, the whole text is withheld (fail closed).
 * - Linear time: the automaton is O(n), every rule is bounded, a pass is O(n + matches).
 * - Retired values (rotated away or deleted) stay redacted until `clear()` (the vault locking):
 *   an old credential in a log is still a leaked credential.
 *
 * Not covered, and said so in the README: secrets that are re-encoded in ways not listed above
 * (double base64, encryption, character substitution), secrets split by anything other than
 * whitespace or invisible characters, and values with fewer than 8 non-whitespace characters.
 */
import { AhoCorasick } from "./ac";
import { DETECTION_RULES, type DetectionRule } from "./rules";
import type { SecretValueSink } from "./secrets";
import { isIgnorable, secretVariants } from "./variants";

/** Label of exact-match redactions of vault-held values. */
export const EXACT_RULE_ID = "vault-secret";
export const REDACTION_MARKER = /\[REDACTED:[a-z0-9-]{1,48}\]/g;
/** What `scrub` returns when it cannot reach a fixed point. Itself a fixed point. */
export const UNSCRUBBABLE = "[REDACTED:unscrubbable]";
/** Marker ids written by code that is not a rule: `sanitize` and the fail-closed answers. */
const FIXED_MARKER_IDS = ["unscrubbable", "too-deep"] as const;
const MAX_PASSES = 8;
const MAX_RETIRED = 256;
const MAX_DEPTH = 64;

export const marker = (id: string): string => `[REDACTED:${id}]`;

interface Hit {
  start: number;
  end: number;
  /** 0 for exact matches, then the rule's position + 1: lower wins a label tie. */
  rank: number;
  id: string;
}

export interface ScrubberOptions {
  /** Defaults to every built-in rule. */
  rules?: readonly DetectionRule[];
}

export class Scrubber implements SecretValueSink {
  readonly #rules: readonly DetectionRule[];
  /** The ids this scrubber writes into markers. Only a marker with one of these is a barrier. */
  readonly #markerIds: ReadonlySet<string>;
  readonly #active = new Map<string, { value: string; variants: string[] }>();
  readonly #retired: string[][] = [];
  #ac: AhoCorasick | undefined;
  #dirty = false;

  constructor(opts: ScrubberOptions = {}) {
    this.#rules = opts.rules ?? DETECTION_RULES;
    this.#markerIds = new Set([
      EXACT_RULE_ID,
      ...FIXED_MARKER_IDS,
      ...this.#rules.map((r) => r.id),
    ]);
  }

  get ruleIds(): readonly string[] {
    return this.#rules.map((r) => r.id);
  }

  /** How many vault-held values are currently matched exactly (retired ones not counted). */
  get trackedCount(): number {
    return this.#active.size;
  }

  // ---------------------------------------------------------------- SecretValueSink

  track(id: string, value: string): void {
    if (typeof value !== "string" || value.length === 0) return;
    const prior = this.#active.get(id);
    if (prior?.value === value) return;
    if (prior) this.#retire(prior.variants);
    this.#active.set(id, { value, variants: secretVariants(value) });
    this.#dirty = true;
  }

  untrack(id: string): void {
    const prior = this.#active.get(id);
    if (!prior) return;
    this.#active.delete(id);
    this.#retire(prior.variants);
    this.#dirty = true;
  }

  /** Forgets every value, retired ones included. Called when the vault locks. */
  clear(): void {
    this.#active.clear();
    this.#retired.length = 0;
    this.#ac = undefined;
    this.#dirty = false;
  }

  #retire(variants: string[]): void {
    if (variants.length === 0) return;
    this.#retired.push(variants);
    if (this.#retired.length > MAX_RETIRED) this.#retired.shift();
  }

  #automaton(): AhoCorasick | undefined {
    if (this.#dirty || this.#ac === undefined) {
      const ac = new AhoCorasick();
      for (const { variants } of this.#active.values()) for (const v of variants) ac.add(v);
      for (const variants of this.#retired) for (const v of variants) ac.add(v);
      this.#ac = ac.patternCount === 0 ? undefined : ac.build();
      this.#dirty = false;
    }
    return this.#ac;
  }

  // ---------------------------------------------------------------- scrubbing

  /** Redacts secrets in `text`. A plain function value, so it can be passed as a port. */
  readonly scrub = (text: string): string => {
    if (typeof text !== "string") text = String(text);
    if (text.length === 0) return text;
    let cur = text;
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      const next = this.#pass(cur);
      if (next === cur) return cur;
      cur = next;
    }
    return UNSCRUBBABLE;
  };

  /**
   * Scrubs every string in a JSON-like value, keys included. For `AuditLog`'s `sanitize` hook and
   * trace writers. Anything nested deeper than 64 levels (or cyclic) is replaced by a marker.
   */
  readonly sanitize = (value: unknown): unknown => this.#deep(value, 0);

  #deep(v: unknown, depth: number): unknown {
    if (typeof v === "string") return this.scrub(v);
    if (v === null || typeof v !== "object") return v;
    if (depth >= MAX_DEPTH) return marker("too-deep");
    if (Array.isArray(v)) return v.map((x) => this.#deep(x, depth + 1));
    const proto: unknown = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return v; // Dates and the like.
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[this.scrub(k)] = this.#deep(x, depth + 1);
    return out;
  }

  #pass(text: string): string {
    // Only a marker this scrubber could have written is an opaque barrier. A lookalike that anyone
    // else typed, such as `[REDACTED:` + a lower-case secret + `]`, is ordinary text: otherwise
    // wrapping a value in brackets would carry it through unscrubbed.
    const markers = [...text.matchAll(REDACTION_MARKER)].filter((m) =>
      this.#markerIds.has(m[0].slice("[REDACTED:".length, -1)),
    );
    if (markers.length === 0) return this.#segment(text);
    let out = "";
    let at = 0;
    for (const m of markers) {
      out += this.#segment(text.slice(at, m.index));
      out += m[0];
      at = m.index + m[0].length;
    }
    return out + this.#segment(text.slice(at));
  }

  /** Text with no marker in it. */
  #segment(seg: string): string {
    if (seg.length === 0) return seg;
    const hits: Hit[] = [];
    this.#exact(seg, hits);
    let lower: string | undefined;
    this.#rules.forEach((rule, i) => {
      if (rule.keywords) {
        lower ??= seg.toLowerCase();
        const text = lower;
        if (!rule.keywords.some((k) => text.includes(k))) return;
      }
      for (const [start, end] of rule.find(seg))
        hits.push({ start, end, rank: i + 1, id: rule.id });
    });
    return hits.length === 0 ? seg : redact(seg, hits);
  }

  #exact(seg: string, hits: Hit[]): void {
    const ac = this.#automaton();
    if (!ac) return;
    // Matches arrive by end position; fold overlaps as they come so memory stays constant.
    let from = -1;
    let to = -1;
    ac.scanIgnoring(seg, isIgnorable, (s, e) => {
      if (to >= 0 && s <= to) {
        if (s < from) from = s;
        if (e > to) to = e;
        return;
      }
      if (to >= 0) hits.push({ start: from, end: to, rank: 0, id: EXACT_RULE_ID });
      from = s;
      to = e;
    });
    if (to >= 0) hits.push({ start: from, end: to, rank: 0, id: EXACT_RULE_ID });
  }
}

/**
 * Replaces the union of overlapping hits with one marker each, labelled by the best-ranked hit
 * in it (exact matches first, then rule order). Touching hits stay separate.
 */
function redact(text: string, hits: Hit[]): string {
  hits.sort((a, b) => a.start - b.start || a.rank - b.rank || b.end - a.end);
  const parts: string[] = [];
  let at = 0;
  let cur = hits[0] as Hit;
  let end = cur.end;
  let label = cur;
  const flush = (): void => {
    parts.push(text.slice(at, cur.start), marker(label.id));
    at = end;
  };
  for (let i = 1; i < hits.length; i++) {
    const h = hits[i] as Hit;
    if (h.start < end) {
      if (h.end > end) end = h.end;
      if (h.rank < label.rank) label = h; // A known vault value outranks any rule.
      continue;
    }
    flush();
    cur = h;
    label = h;
    end = h.end;
  }
  flush();
  parts.push(text.slice(at));
  return parts.join("");
}

const defaultScrubber = new Scrubber();

/** Rules only, no vault-held values: for code that has no vault (tests, the CLI, other packages). */
export const scrub = (text: string): string => defaultScrubber.scrub(text);
