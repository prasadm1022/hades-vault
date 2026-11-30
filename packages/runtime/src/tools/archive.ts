import { z } from "zod";
import { CLEAN_TAINT, type Taint } from "@hades/schemas";
import { jsonSchema, parseArgs, type InternalTool, type ToolExecResult } from "./registry";

const Args = z.object({
  query: z.string().min(1).max(500).optional().describe("Words to look for in archived messages."),
  id: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe("Archive id to read in full (from the compaction notice)."),
  from: z.int().nonnegative().optional().describe("With id: first message index to read."),
  limit: z.int().min(1).max(20).optional().describe("With query: maximum hits (default 5)."),
});

export const SEARCH_ARCHIVE = "search_archive";

/**
 * Lets the model pull compacted-away messages back. With `query` it returns ranked snippets;
 * with `id` it returns the segment in full (paged). Content keeps its taint, so retrieved
 * untrusted text is wrapped again by the runner.
 */
export function createArchiveTool(): InternalTool {
  return {
    executor: "internal",
    spec: {
      name: SEARCH_ARCHIVE,
      description:
        "Search or read earlier parts of this conversation that were archived to save space. " +
        "Use `query` to find messages, or `id` (from the compaction notice) to read a whole segment.",
      inputSchema: jsonSchema(Args),
      actionClass: "read",
    },
    async execute(raw, ctx): Promise<ToolExecResult> {
      const a = parseArgs(Args, raw);
      if (a.id === undefined && a.query === undefined)
        return { content: "provide `query` or `id`", isError: true };
      if (a.id !== undefined) {
        const r = ctx.archive.render(a.id, a.from ?? 0);
        if (!r) return { content: `no archive segment ${a.id}`, isError: true };
        const more = r.next !== undefined ? `\n[more: call again with from=${r.next}]` : "";
        return { content: r.text + more, ...(r.taint.tainted ? { taint: r.taint } : {}) };
      }
      const hits = ctx.archive.search(a.query as string, a.limit ?? 5);
      if (!hits.length) return { content: "no matches in the archive" };
      let taint: Taint = CLEAN_TAINT;
      const lines = hits.map((h) => {
        if (h.taint.tainted)
          taint = { tainted: true, sources: [...new Set([...taint.sources, ...h.taint.sources])] };
        return `${h.archiveId}#${h.messageIndex} (${h.role}, score ${h.score}): ${h.snippet}`;
      });
      return { content: lines.join("\n"), ...(taint.tainted ? { taint } : {}) };
    },
  };
}
