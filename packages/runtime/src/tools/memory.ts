import { z } from "zod";
import type { Taint } from "@hades/schemas";
import {
  jsonSchema,
  parseArgs,
  ToolInputError,
  type LocalTool,
  type ToolExecResult,
} from "./registry";

export interface MemoryRecord {
  key: string;
  text: string;
  tags?: string[];
  updatedAt?: string;
  /** Set when the record was derived from untrusted content; reading it taints the run. */
  taint?: Taint;
}

/** What the runtime needs from a memory backend; @hades/memory is adapted to this by the CLI. */
export interface MemoryStore {
  read(
    q: { query?: string; key?: string; limit: number },
    who: { employeeId: string; runId: string },
  ): Promise<MemoryRecord[]>;
  write(
    rec: { key?: string; text: string; tags?: string[] },
    who: { employeeId: string; runId: string },
  ): Promise<{ key: string }>;
}

const ReadArgs = z.object({
  query: z.string().max(500).optional().describe("Words to search for."),
  key: z.string().max(200).optional().describe("Exact record key."),
  limit: z.int().min(1).max(20).optional(),
});
const WriteArgs = z.object({
  key: z
    .string()
    .max(200)
    .optional()
    .describe("Update this record, or create a new one when omitted."),
  text: z.string().min(1).max(20_000),
  tags: z.array(z.string().max(60)).max(20).optional(),
});

/** `memory.read` and `memory.write` over an injected store. Writes are local to the store. */
export function createMemoryTools(store: MemoryStore): LocalTool[] {
  const read: LocalTool = {
    executor: "local",
    spec: {
      name: "memory.read",
      description: "Look up saved notes and lessons, by key or by search words.",
      inputSchema: jsonSchema(ReadArgs),
      actionClass: "read",
    },
    async execute(raw, ctx): Promise<ToolExecResult> {
      const a = parseArgs(ReadArgs, raw);
      if (a.query === undefined && a.key === undefined)
        throw new ToolInputError("give `query` or `key`");
      const recs = await store.read(
        {
          ...(a.query !== undefined ? { query: a.query } : {}),
          ...(a.key !== undefined ? { key: a.key } : {}),
          limit: a.limit ?? 5,
        },
        { employeeId: ctx.employeeId, runId: ctx.runId },
      );
      if (!recs.length) return { content: "no matching memory" };
      const sources = new Set<string>();
      for (const r of recs) if (r.taint?.tainted) for (const s of r.taint.sources) sources.add(s);
      return {
        content: recs
          .map((r) => `[${r.key}]${r.tags?.length ? ` (${r.tags.join(", ")})` : ""} ${r.text}`)
          .join("\n\n"),
        ...(sources.size || recs.some((r) => r.taint?.tainted)
          ? { taint: { tainted: true, sources: [...sources] } }
          : {}),
      };
    },
  };
  const write: LocalTool = {
    executor: "local",
    spec: {
      name: "memory.write",
      description: "Save a note for later runs. Do not store secrets.",
      inputSchema: jsonSchema(WriteArgs),
      actionClass: "write-local",
    },
    async execute(raw, ctx): Promise<ToolExecResult> {
      const a = parseArgs(WriteArgs, raw);
      const r = await store.write(
        {
          ...(a.key !== undefined ? { key: a.key } : {}),
          text: a.text,
          ...(a.tags ? { tags: a.tags } : {}),
        },
        { employeeId: ctx.employeeId, runId: ctx.runId },
      );
      return { content: `saved memory ${r.key}` };
    },
  };
  return [read, write];
}
