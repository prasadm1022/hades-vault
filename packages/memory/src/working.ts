import type { ClockPort, IdPort } from "@hades/schemas";
import { fail } from "./errors";
import type { Scrub } from "./graph";

/*
 * Working memory: what one run is holding in mind right now, kept inside a token budget.
 *
 * When it grows past the budget the oldest items that are not pinned are folded into one summary
 * item. The originals are not thrown away: they are handed to `archive` (so episodic memory can keep
 * them) and can be read back with `expand`. Pinned items (the task, the constraints) and the most
 * recent items are never folded unless nothing else is left to fold.
 */

export type WorkingRole = "note" | "observation" | "decision" | "summary";

export interface WorkingItem {
  id: string;
  role: WorkingRole;
  text: string;
  pinned: boolean;
  tokens: number;
  at: string;
  /** Derived from content outside the trust boundary. A summary is tainted if any original was. */
  tainted: boolean;
}

export interface WorkingOptions {
  maxTokens: number;
  clock: ClockPort;
  ids: IdPort;
  scrub: Scrub;
  /** Items at the end that are folded last. Default 3. */
  keepRecent?: number;
  estimate?: (text: string) => number;
  /** Writes the summary text. The default keeps the first sentence of each item. */
  summarize?: (items: readonly WorkingItem[]) => string;
  /** Called with each summary and the items it replaced. */
  archive?: (summary: WorkingItem, originals: readonly WorkingItem[]) => void;
  /** Summaries whose originals can still be expanded. Default 200. */
  maxArchived?: number;
}

export interface CompressResult {
  /** Items folded away. */
  folded: number;
  /** Still over budget after folding everything that could be folded. */
  overBudget: boolean;
}

const defaultEstimate = (t: string): number => Math.ceil(t.length / 4);

const firstSentence = (t: string): string => {
  const s = (/^[^.!?\n]+[.!?]?/.exec(t.trim())?.[0] ?? t).trim();
  return s.length > 100 ? `${s.slice(0, 99)}…` : s;
};

const defaultSummarize = (items: readonly WorkingItem[]): string =>
  `[summary of ${items.length} earlier items] ${items.map((i) => (i.role === "summary" ? i.text.replace(/^\[summary of \d+ earlier items\]\s*/, "") : `${i.role}: ${firstSentence(i.text)}`)).join("; ")}`;

export class WorkingMemory {
  private list: WorkingItem[] = [];
  private readonly archived = new Map<string, WorkingItem[]>();
  private readonly keep: number;
  private readonly estimate: (t: string) => number;

  constructor(private readonly o: WorkingOptions) {
    if (!Number.isInteger(o.maxTokens) || o.maxTokens < 16)
      fail("invalid-input", "maxTokens must be an integer of at least 16");
    this.keep = o.keepRecent ?? 3;
    this.estimate = o.estimate ?? defaultEstimate;
  }

  add(
    text: string,
    opts: { role?: WorkingRole; pinned?: boolean; tainted?: boolean } = {},
  ): WorkingItem {
    const clean = this.o.scrub(text);
    const item: WorkingItem = {
      id: this.o.ids.next("wm"),
      role: opts.role ?? "note",
      text: clean,
      pinned: opts.pinned ?? false,
      tokens: this.estimate(clean),
      at: this.o.clock.now().toISOString(),
      tainted: opts.tainted ?? false,
    };
    this.list.push(item);
    if (this.tokens() > this.o.maxTokens) this.compress();
    return item;
  }

  items(): WorkingItem[] {
    return this.list.map((i) => ({ ...i }));
  }

  tokens(): number {
    return this.list.reduce((n, i) => n + i.tokens, 0);
  }

  isTainted(): boolean {
    return this.list.some((i) => i.tainted);
  }

  render(): string {
    return this.list.map((i) => i.text).join("\n");
  }

  /**
   * The items a summary replaced, if they are still held. A summary can itself replace earlier
   * summaries; with `deep` those are replaced by their own originals, back to the first items.
   */
  expand(summaryId: string, o: { deep?: boolean } = {}): WorkingItem[] | undefined {
    const once = this.archived.get(summaryId);
    if (!once) return undefined;
    const out = once.flatMap((i) =>
      o.deep && i.role === "summary" ? (this.expand(i.id, o) ?? [i]) : [i],
    );
    return out.map((i) => ({ ...i }));
  }

  /** Fold old, unpinned items into a summary until the budget fits or nothing more can be folded. */
  compress(): CompressResult {
    let folded = 0;
    for (let keep = this.keep; keep >= 1 && this.tokens() > this.o.maxTokens; keep--) {
      const tail = new Set(this.list.slice(-keep).map((i) => i.id));
      const victims = this.list.filter((i) => !i.pinned && !tail.has(i.id));
      // One item can only be folded if its summary is shorter than it is.
      if (victims.length === 0 || (victims.length === 1 && victims[0]?.role === "summary"))
        continue;
      const at = this.list.indexOf(victims[0] as WorkingItem);
      const text = this.shrink(
        this.o.scrub((this.o.summarize ?? defaultSummarize)(victims)),
        victims,
      );
      const summary: WorkingItem = {
        id: this.o.ids.next("wm"),
        role: "summary",
        text,
        pinned: false,
        tokens: this.estimate(text),
        at: this.o.clock.now().toISOString(),
        tainted: victims.some((v) => v.tainted),
      };
      const gone = new Set(victims.map((v) => v.id));
      this.list = this.list.filter((i) => !gone.has(i.id));
      this.list.splice(Math.min(at, this.list.length), 0, summary);
      this.remember(summary, victims);
      folded += victims.length;
    }
    return { folded, overBudget: this.tokens() > this.o.maxTokens };
  }

  clear(): void {
    this.list = [];
    this.archived.clear();
  }

  /** A summary must be shorter than what it replaces, or folding would not help. */
  private shrink(text: string, victims: readonly WorkingItem[]): string {
    const before = victims.reduce((n, v) => n + v.tokens, 0);
    const limit = Math.max(8, Math.floor(before / 2));
    if (this.estimate(text) <= limit) return text;
    // The estimate is characters over four unless the caller replaced it; clip by characters and re-check.
    let t = text;
    while (t.length > 12 && this.estimate(t) > limit)
      t = `${t.slice(0, Math.max(11, Math.floor(t.length * 0.8)))}…`;
    return t;
  }

  private remember(summary: WorkingItem, originals: readonly WorkingItem[]): void {
    this.archived.set(summary.id, [...originals]);
    const max = this.o.maxArchived ?? 200;
    while (this.archived.size > max)
      this.archived.delete(this.archived.keys().next().value as string);
    this.o.archive?.(summary, originals);
  }
}
