/**
 * Reversible context compaction. When the conversation outgrows its token budget, old turns are
 * moved whole into a `ContextArchive` (nothing is rewritten or dropped) and replaced by one short
 * stub message that names the archive ids and carries a summary. `expandArchive` puts the original
 * conversation back exactly, and the `search_archive` tool lets the model pull details back in.
 *
 * Layout of a compacted conversation:
 *   [0] the task message (never archived)
 *   [1] the stub (only once something was archived)
 *   [2..] the recent tail, kept verbatim
 */
import { z } from "zod";
import {
  CLEAN_TAINT,
  Message as MessageSchema,
  mergeTaint,
  type ContentBlock,
  type Message,
  type Taint,
} from "@hades/schemas";
import { wrapUntrusted } from "./envelope";

/** Estimates tokens for a piece of text. Injectable; the default is a rough 4 chars per token. */
export type TokenEstimator = (text: string) => number;
export const estimateTokens: TokenEstimator = (text) => Math.ceil(text.length / 4);

const PER_MESSAGE_OVERHEAD = 4;
const PER_BLOCK_OVERHEAD = 2;

export function blockText(b: ContentBlock): string {
  switch (b.type) {
    case "text":
      return b.text;
    case "tool_use":
      return `${b.name} ${JSON.stringify(b.input)}`;
    case "tool_result":
      return b.content;
  }
}

export const messageText = (m: Message): string => m.content.map(blockText).join("\n");

export function estimateMessageTokens(m: Message, est: TokenEstimator = estimateTokens): number {
  let n = PER_MESSAGE_OVERHEAD;
  for (const b of m.content) n += est(blockText(b)) + PER_BLOCK_OVERHEAD;
  return n;
}

export const estimateMessagesTokens = (
  ms: readonly Message[],
  est: TokenEstimator = estimateTokens,
): number => ms.reduce((a, m) => a + estimateMessageTokens(m, est), 0);

export interface ArchiveSegment {
  id: string;
  messages: Message[];
  /** Cumulative summary as of this segment (the stub shows the newest segment's). */
  summary: string;
  /** Merged taint of every tool result in the segment. */
  taint: Taint;
  archivedAt: string;
}

export interface ArchiveHit {
  archiveId: string;
  messageIndex: number;
  role: Message["role"];
  score: number;
  snippet: string;
  taint: Taint;
}

const SegmentSchema = z.object({
  id: z.string(),
  messages: z.array(MessageSchema),
  summary: z.string(),
  taint: z.object({ tainted: z.boolean(), sources: z.array(z.string()) }),
  archivedAt: z.string(),
});

const terms = (q: string): string[] =>
  [
    ...new Set(
      q
        .toLowerCase()
        .split(/[^\p{L}\p{N}_./-]+/u)
        .filter((t) => t.length > 1),
    ),
  ].slice(0, 12);

const count = (hay: string, needle: string): number => {
  let n = 0;
  for (let i = hay.indexOf(needle); i !== -1 && n < 5; i = hay.indexOf(needle, i + needle.length))
    n++;
  return n;
};

function taintOfMessages(ms: readonly Message[]): Taint {
  let t: Taint = CLEAN_TAINT;
  for (const m of ms)
    for (const b of m.content)
      if (b.type === "tool_result" && b.taint?.tainted) t = mergeTaint(t, b.taint);
  return t;
}

/** In-memory store of archived segments for one run. */
export class ContextArchive {
  private readonly segs = new Map<string, ArchiveSegment>();

  add(seg: {
    id: string;
    messages: Message[];
    summary: string;
    archivedAt: string;
  }): ArchiveSegment {
    if (this.segs.has(seg.id)) throw new Error(`archive id already used: ${seg.id}`);
    const stored: ArchiveSegment = {
      ...seg,
      messages: structuredClone(seg.messages),
      taint: taintOfMessages(seg.messages),
    };
    this.segs.set(seg.id, stored);
    return stored;
  }

  get(id: string): ArchiveSegment | undefined {
    return this.segs.get(id);
  }

  ids(): string[] {
    return [...this.segs.keys()];
  }

  get size(): number {
    return this.segs.size;
  }

  /** Merged taint of the given segments (all of them when omitted). */
  taintOf(ids?: readonly string[]): Taint {
    let t: Taint = CLEAN_TAINT;
    for (const id of ids ?? this.ids()) {
      const s = this.segs.get(id);
      if (s) t = mergeTaint(t, s.taint);
    }
    return t;
  }

  /** Keyword search over archived messages. Deterministic: score, then archive order. */
  search(query: string, limit = 5): ArchiveHit[] {
    const ts = terms(query);
    const phrase = query.trim().toLowerCase();
    if (!ts.length) return [];
    const hits: ArchiveHit[] = [];
    for (const s of this.segs.values()) {
      s.messages.forEach((m, messageIndex) => {
        const text = messageText(m);
        const low = text.toLowerCase();
        let score = 0;
        let first = -1;
        for (const t of ts) {
          const c = count(low, t);
          if (c) {
            score += c;
            const at = low.indexOf(t);
            if (first === -1 || at < first) first = at;
          }
        }
        if (!score) return;
        if (phrase.length > 3 && low.includes(phrase)) score += 3;
        const from = Math.max(0, first - 60);
        const snippet = `${from > 0 ? "..." : ""}${text.slice(from, from + 200)}${from + 200 < text.length ? "..." : ""}`;
        hits.push({
          archiveId: s.id,
          messageIndex,
          role: m.role,
          score,
          snippet,
          taint: taintOfMessages([m]),
        });
      });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, Math.max(1, limit));
  }

  /** Render a whole segment as text, from message `from`, up to `maxChars`. */
  render(
    id: string,
    from = 0,
    maxChars = 20_000,
  ): { text: string; next?: number; taint: Taint } | undefined {
    const s = this.segs.get(id);
    if (!s) return undefined;
    const lines: string[] = [];
    let used = 0;
    let next: number | undefined;
    for (let i = Math.max(0, from); i < s.messages.length; i++) {
      const m = s.messages[i] as Message;
      const body = m.content
        .map((b) =>
          b.type === "text"
            ? b.text
            : b.type === "tool_use"
              ? `[tool_use ${b.id} ${b.name} ${JSON.stringify(b.input)}]`
              : `[tool_result ${b.toolUseId}${b.isError ? " ERROR" : ""}] ${b.content}`,
        )
        .join("\n");
      const line = `#${i} ${m.role}: ${body}`;
      if (used + line.length > maxChars && lines.length) {
        next = i;
        break;
      }
      lines.push(line.length > maxChars ? `${line.slice(0, maxChars)}...[truncated]` : line);
      used += line.length;
    }
    return { text: lines.join("\n"), ...(next !== undefined ? { next } : {}), taint: s.taint };
  }

  toJSON(): ArchiveSegment[] {
    return structuredClone([...this.segs.values()]);
  }

  static fromJSON(raw: unknown): ContextArchive {
    const a = new ContextArchive();
    for (const s of z.array(SegmentSchema).parse(raw)) a.segs.set(s.id, s as ArchiveSegment);
    return a;
  }
}

// --- the stub -------------------------------------------------------------------------------

const STUB_RE = /^\[COMPACTED CONTEXT ids=([A-Za-z0-9_.:,-]*)\]\n/;

/** Archive ids named by a stub message, or undefined when the message is not a stub. */
export function parseStub(m: Message | undefined): string[] | undefined {
  if (!m || m.role !== "user" || m.content.length !== 1) return undefined;
  const b = m.content[0];
  if (!b || b.type !== "text") return undefined;
  const r = STUB_RE.exec(b.text);
  return r ? (r[1] ?? "").split(",").filter(Boolean) : undefined;
}

function buildStub(ids: string[], summary: string, taint: Taint): Message {
  const summaryText = taint.tainted
    ? wrapUntrusted(summary, taint.sources, `${ids.at(-1) ?? "arc"}-s`)
    : summary;
  return {
    role: "user",
    content: [
      {
        type: "text",
        text:
          `[COMPACTED CONTEXT ids=${ids.join(",")}]\n` +
          `Earlier messages were moved out of this conversation to save space. Archive ids: ${ids.join(", ")}.\n` +
          `Summary of what was archived: ${summaryText}\n` +
          `To read the originals, call search_archive with a query, or with an id to read a whole segment.`,
      },
    ],
  };
}

export type Summarizer = (
  messages: Message[],
  ctx: { archiveId: string; previousSummary?: string },
) => string | Promise<string>;

/** Deterministic default: counts and tool names only, never content (content may be untrusted). */
export const defaultSummarizer: Summarizer = (messages, ctx) => {
  const tools = new Map<string, number>();
  let errors = 0;
  let users = 0;
  let assistants = 0;
  for (const m of messages) {
    if (m.role === "user") users++;
    else assistants++;
    for (const b of m.content) {
      if (b.type === "tool_use") tools.set(b.name, (tools.get(b.name) ?? 0) + 1);
      if (b.type === "tool_result" && b.isError) errors++;
    }
  }
  const used = [...tools.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([n, c]) => `${n} x${c}`);
  const prev = ctx.previousSummary ? ` Before that: ${ctx.previousSummary.slice(-500)}` : "";
  return (
    `${messages.length} messages archived as ${ctx.archiveId} (${users} user, ${assistants} assistant). ` +
    `Tools called: ${used.length ? used.join(", ") : "none"}. Failed tool results: ${errors}.${prev}`
  );
};

export interface CompactOptions {
  /** Maximum tokens for system prompt, tool specs and messages together. */
  budgetTokens: number;
  /** Tokens already spent outside `messages` (system prompt, tool specs). */
  fixedTokens?: number;
  /** Prefer to keep this many trailing messages verbatim. Default 6. */
  keepRecent?: number;
  /** Compact down to this fraction of the budget so the next turns do not trigger it again. Default 0.6. */
  targetRatio?: number;
  estimator?: TokenEstimator;
  summarize?: Summarizer;
  archive: ContextArchive;
  newId: () => string;
  now: () => Date;
}

export interface CompactResult {
  messages: Message[];
  compacted: boolean;
  /** Id of the segment created by this call. */
  archiveId?: string;
  tokensBefore: number;
  tokensAfter: number;
  /** False when even the minimum conversation does not fit the budget. */
  fits: boolean;
}

/** A cut is valid when no tool_result in the kept tail answers a tool_use that was archived. */
function validCut(messages: readonly Message[], start: number, cut: number): boolean {
  const archivedUses = new Set<string>();
  for (let i = start; i < cut; i++)
    for (const b of (messages[i] as Message).content)
      if (b.type === "tool_use") archivedUses.add(b.id);
  for (let i = cut; i < messages.length; i++)
    for (const b of (messages[i] as Message).content)
      if (b.type === "tool_result" && archivedUses.has(b.toolUseId)) return false;
  return true;
}

export async function compactMessages(
  messages: Message[],
  o: CompactOptions,
): Promise<CompactResult> {
  const est = o.estimator ?? estimateTokens;
  const fixed = o.fixedTokens ?? 0;
  const total = (ms: readonly Message[]) => fixed + estimateMessagesTokens(ms, est);
  const before = total(messages);
  const unchanged = (fits: boolean): CompactResult => ({
    messages,
    compacted: false,
    tokensBefore: before,
    tokensAfter: before,
    fits,
  });
  if (before <= o.budgetTokens) return unchanged(true);

  const oldIds = parseStub(messages[1]) ?? [];
  const hasStub = parseStub(messages[1]) !== undefined;
  const start = hasStub ? 2 : 1;
  const n = messages.length;
  if (n - start < 2) return unchanged(false); // nothing archivable that keeps a tail

  const head = messages[0] as Message;
  const keepRecent = Math.max(1, o.keepRecent ?? 6);
  const target = Math.floor(o.budgetTokens * (o.targetRatio ?? 0.6));

  // Size of the stub is unknown until summarised; estimate it from a placeholder of typical size.
  const stubGuess = estimateMessageTokens(
    buildStub([...oldIds, "arc_xxxxxxxxxxxxxxxx"], "x".repeat(300), CLEAN_TAINT),
    est,
  );
  const sizeWithCut = (cut: number): number =>
    fixed +
    estimateMessageTokens(head, est) +
    stubGuess +
    estimateMessagesTokens(messages.slice(cut), est);

  const cuts: number[] = [];
  for (let c = start + 1; c <= n - 1; c++) if (validCut(messages, start, c)) cuts.push(c);
  if (!cuts.length) return unchanged(false);

  const pick = (limit: number, maxCut: number): number | undefined =>
    cuts.find((c) => c <= maxCut && sizeWithCut(c) <= limit);
  const preferred = n - keepRecent;
  let cut =
    pick(target, preferred) ?? pick(o.budgetTokens, preferred) ?? pick(o.budgetTokens, n - 1);
  let fits = cut !== undefined;
  if (cut === undefined) cut = cuts[cuts.length - 1] as number; // best effort: archive as much as possible

  const archived = messages.slice(start, cut);
  const archiveId = o.newId();
  const previousSummary = oldIds.length
    ? o.archive.get(oldIds[oldIds.length - 1] as string)?.summary
    : undefined;
  const summarize = o.summarize ?? defaultSummarizer;
  const summary = await summarize(archived, {
    archiveId,
    ...(previousSummary !== undefined ? { previousSummary } : {}),
  });
  o.archive.add({ id: archiveId, messages: archived, summary, archivedAt: o.now().toISOString() });

  const ids = [...oldIds, archiveId];
  const stub = buildStub(ids, summary, o.archive.taintOf(ids));
  const out = [head, stub, ...messages.slice(cut)];
  const after = total(out);
  fits = after <= o.budgetTokens;
  return {
    messages: out,
    compacted: true,
    archiveId,
    tokensBefore: before,
    tokensAfter: after,
    fits,
  };
}

/** Rebuild the original conversation from a compacted one. The inverse of `compactMessages`. */
export function expandArchive(messages: readonly Message[], archive: ContextArchive): Message[] {
  const ids = parseStub(messages[1]);
  if (!ids) return structuredClone([...messages]);
  const restored: Message[] = [];
  for (const id of ids) {
    const seg = archive.get(id);
    if (!seg) throw new Error(`archive segment missing: ${id}`);
    restored.push(...structuredClone(seg.messages));
  }
  return [
    structuredClone(messages[0] as Message),
    ...restored,
    ...structuredClone(messages.slice(2)),
  ];
}
