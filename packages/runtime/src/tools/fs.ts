/**
 * Filesystem tools, confined to the roots the gateway granted for each call (`ctx.constraints.roots`).
 * Names match vaultd's catalog (`fs.read`, `fs.list`, `fs.search`, `fs.write`, `fs.edit`, `fs.delete`).
 * The brief's `fs.patch` is `fs.edit` here: the catalog classifies unknown tool names as irreversible.
 */
import { constants as C } from "node:fs";
import { mkdir, readdir, unlink, lstat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { Taint } from "@hades/schemas";
import {
  jsonSchema,
  parseArgs,
  ToolInputError,
  type LocalTool,
  type ToolContext,
  type ToolExecResult,
} from "./registry";
import {
  openChecked,
  PathDeniedError,
  PathGuard,
  type PathFs,
  nodePathFs,
  type ResolvedPath,
} from "./path";

export interface FsToolOptions {
  /** Max bytes returned by fs.read. Default 256 KiB. */
  maxReadBytes?: number;
  /** Max bytes accepted by fs.write and handled by fs.edit. Default 2 MiB. */
  maxWriteBytes?: number;
  /** Max entries returned by fs.list and matches by fs.search. */
  maxEntries?: number;
  /** Files under these root-relative prefixes are untrusted: reading them taints the run. */
  untrustedPrefixes?: string[];
  /** Custom per-file taint decision (wins over `untrustedPrefixes`). */
  fileTaint?: (info: { rel: string; root: string }) => Taint | undefined;
  /** Filesystem seam for tests. */
  pathFs?: PathFs;
}

const DEFAULTS = { maxReadBytes: 256 * 1024, maxWriteBytes: 2 * 1024 * 1024, maxEntries: 500 };
const SKIP_DIRS = new Set([".git", "node_modules"]);

async function guardFor(ctx: ToolContext, o: FsToolOptions): Promise<PathGuard> {
  return PathGuard.create(ctx.constraints.roots, o.pathFs ?? nodePathFs);
}

function taintFor(o: FsToolOptions, r: Pick<ResolvedPath, "rel" | "root">): Taint | undefined {
  if (o.fileTaint) {
    const t = o.fileTaint({ rel: r.rel, root: r.root });
    if (t) return t;
  }
  for (const p of o.untrustedPrefixes ?? []) {
    const pre = p.replace(/^\/+|\/+$/g, "");
    if (r.rel === pre || r.rel.startsWith(`${pre}/`))
      return { tainted: true, sources: [`file:${r.rel}`] };
  }
  return undefined;
}

const looksBinary = (buf: Buffer): boolean => buf.subarray(0, 4096).includes(0);

/**
 * `.git` holds a repository's config (remotes, hooks, filters), so a write there redirects a push
 * or runs code the next time git does (finding F6). No write tool touches a path with a `.git`
 * segment, whether the model spelled it or a symbolic link resolved to it. Trailing dots and
 * spaces are ignored and case is folded, because some filesystems treat them as the same name.
 */
function refuseGitInternals(...paths: Array<string | undefined>): void {
  for (const p of paths) {
    if (p === undefined) continue;
    for (const seg of p.split(/[\\/]+/)) {
      if (seg.replace(/[. ]+$/, "").toLowerCase() === ".git")
        throw new PathDeniedError(
          "writing to .git is not allowed: it holds the repository's config",
        );
    }
  }
}

/** Convert tool-level failures into error results the model can read; rethrow anything unexpected. */
async function guarded(fn: () => Promise<ToolExecResult>): Promise<ToolExecResult> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof PathDeniedError || e instanceof ToolInputError)
      return { content: e.message, isError: true };
    const c = (e as { code?: string }).code;
    if (c === "ENOENT") return { content: "no such file or directory", isError: true };
    if (c === "EISDIR") return { content: "is a directory", isError: true };
    if (c === "ENOTDIR") return { content: "not a directory", isError: true };
    if (c === "EEXIST") return { content: "file already exists", isError: true };
    if (c === "EACCES" || c === "EPERM")
      return { content: "permission denied by the operating system", isError: true };
    if (c === "ELOOP") return { content: "refusing to follow a symbolic link", isError: true };
    throw e;
  }
}

async function readText(
  guard: PathGuard,
  real: string,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean; size: number }> {
  const fh = await openChecked(guard, real, C.O_RDONLY);
  try {
    const st = await fh.stat();
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const { bytesRead } = await fh.read(buf, got, len - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    const data = buf.subarray(0, got);
    if (looksBinary(data)) throw new ToolInputError("binary file refused");
    return { text: data.toString("utf8"), truncated: st.size > maxBytes, size: st.size };
  } finally {
    await fh.close();
  }
}

const ReadArgs = z.object({
  path: z.string().describe("File path, absolute or relative to the first workspace root."),
  startLine: z.int().min(1).optional().describe("First line to return (1-based)."),
  maxLines: z.int().min(1).max(5000).optional().describe("Maximum number of lines."),
});

const ListArgs = z.object({
  path: z.string().optional().describe("Directory; defaults to the first root."),
});

const SearchArgs = z.object({
  query: z.string().min(1).max(300).describe("Literal text to find (not a regular expression)."),
  path: z.string().optional().describe("Directory to search; defaults to the first root."),
  glob: z
    .string()
    .max(200)
    .optional()
    .describe("Only files whose path matches, e.g. `**/*.ts` or `*.md`."),
  ignoreCase: z.boolean().optional(),
  maxResults: z.int().min(1).max(500).optional(),
});

const WriteArgs = z.object({
  path: z.string(),
  content: z.string(),
  createDirs: z.boolean().optional().describe("Create missing parent directories inside the root."),
  overwrite: z.boolean().optional().describe("Default true. When false, fail if the file exists."),
});

const EditArgs = z.object({
  path: z.string(),
  edits: z
    .array(
      z.object({
        oldText: z
          .string()
          .min(1)
          .describe("Exact text to replace; must occur once unless replaceAll."),
        newText: z.string(),
        replaceAll: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(100),
});

const DeleteArgs = z.object({
  path: z.string().describe("A file (or symbolic link) to delete. Directories are refused."),
});

/** Translate a small glob to a RegExp: `*` within a segment, `**` across, `?` one char. */
export function globToRegExp(glob: string): RegExp {
  if (glob.length > 200 || (glob.match(/\*/g) ?? []).length > 12)
    throw new ToolInputError("glob is too complex");
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

// There is no move tool: write, edit and delete are the writers, and each refuses `.git` paths.
export function createFsTools(opts: FsToolOptions = {}): LocalTool[] {
  const o = { ...DEFAULTS, ...opts };

  const read: LocalTool = {
    executor: "local",
    spec: {
      name: "fs.read",
      description: "Read a text file inside the workspace.",
      inputSchema: jsonSchema(ReadArgs),
      actionClass: "read",
    },
    execute: (raw, ctx) =>
      guarded(async () => {
        const a = parseArgs(ReadArgs, raw);
        const guard = await guardFor(ctx, o);
        const r = await guard.resolve(a.path);
        if (!r.exists) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        const { text, truncated, size } = await readText(guard, r.real, o.maxReadBytes);
        let out = text;
        if (a.startLine !== undefined || a.maxLines !== undefined) {
          const lines = text.split("\n");
          const from = (a.startLine ?? 1) - 1;
          out = lines.slice(from, from + (a.maxLines ?? 5000)).join("\n");
        }
        if (truncated)
          out += `\n[truncated: file is ${size} bytes, showing the first ${o.maxReadBytes}]`;
        const taint = taintFor(opts, r);
        return { content: out, ...(taint ? { taint } : {}) };
      }),
  };

  const list: LocalTool = {
    executor: "local",
    spec: {
      name: "fs.list",
      description: "List a directory inside the workspace (not recursive).",
      inputSchema: jsonSchema(ListArgs),
      actionClass: "read",
    },
    execute: (raw, ctx) =>
      guarded(async () => {
        const a = parseArgs(ListArgs, raw);
        const guard = await guardFor(ctx, o);
        const r = await guard.resolve(a.path ?? guard.roots[0]);
        if (!r.exists) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        const entries = await readdir(r.real, { withFileTypes: true });
        entries.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
        const lines = entries.slice(0, o.maxEntries).map((e) => {
          const kind = e.isSymbolicLink() ? "l" : e.isDirectory() ? "d" : e.isFile() ? "f" : "o";
          return `${kind} ${e.name}${e.isDirectory() ? "/" : ""}`;
        });
        if (entries.length > o.maxEntries)
          lines.push(`[${entries.length - o.maxEntries} more entries not shown]`);
        return { content: lines.join("\n") || "(empty directory)" };
      }),
  };

  const search: LocalTool = {
    executor: "local",
    spec: {
      name: "fs.search",
      description:
        "Find files containing a literal string under a workspace directory. Skips .git, node_modules, " +
        "binary and large files, and never follows symbolic links.",
      inputSchema: jsonSchema(SearchArgs),
      actionClass: "read",
    },
    execute: (raw, ctx) =>
      guarded(async () => {
        const a = parseArgs(SearchArgs, raw);
        const guard = await guardFor(ctx, o);
        const base = await guard.resolve(a.path ?? guard.roots[0]);
        if (!base.exists) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        const glob = a.glob ? globToRegExp(a.glob) : undefined;
        const globHasSlash = a.glob?.includes("/") ?? false;
        const needle = a.ignoreCase ? a.query.toLowerCase() : a.query;
        const max = a.maxResults ?? 100;
        const out: string[] = [];
        let taint: Taint | undefined;
        let scanned = 0;
        const stack: { dir: string; rel: string }[] = [{ dir: base.real, rel: "" }];
        while (stack.length && out.length < max && scanned < 5000) {
          const { dir, rel } = stack.pop() as { dir: string; rel: string };
          let entries;
          try {
            entries = await readdir(dir, { withFileTypes: true });
          } catch {
            continue;
          }
          // Files in name order, then subdirectories in name order: the same answer every time.
          entries.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
          const subdirs: { dir: string; rel: string }[] = [];
          for (const e of entries) {
            if (e.isSymbolicLink()) continue; // never follow links while walking
            const childRel = rel ? `${rel}/${e.name}` : e.name;
            const childReal = join(dir, e.name);
            if (e.isDirectory()) {
              if (!SKIP_DIRS.has(e.name)) subdirs.push({ dir: childReal, rel: childRel });
              continue;
            }
            if (!e.isFile()) continue;
            if (glob && !glob.test(globHasSlash ? childRel : e.name)) continue;
            scanned++;
            if (scanned > 5000) break;
            let text: string;
            try {
              text = (await readText(guard, childReal, 1024 * 1024)).text;
            } catch {
              continue; // binary, unreadable or raced: skip
            }
            const hay = a.ignoreCase ? text.toLowerCase() : text;
            if (!hay.includes(needle)) continue;
            const t = taintFor(opts, {
              rel: `${base.rel ? `${base.rel}/` : ""}${childRel}`,
              root: base.root,
            });
            if (t)
              taint = {
                tainted: true,
                sources: [...new Set([...(taint?.sources ?? []), ...t.sources])],
              };
            const lines = text.split("\n");
            for (let i = 0; i < lines.length && out.length < max; i++) {
              const line = lines[i] as string;
              if ((a.ignoreCase ? line.toLowerCase() : line).includes(needle))
                out.push(
                  `${childRel}:${i + 1}: ${line.length > 300 ? `${line.slice(0, 300)}...` : line}`,
                );
            }
          }
          // Popped last-in-first-out, so push in reverse to visit them in name order.
          for (let i = subdirs.length - 1; i >= 0; i--)
            stack.push(subdirs[i] as (typeof subdirs)[number]);
        }
        const note = out.length >= max ? `\n[stopped at ${max} results]` : "";
        return { content: (out.join("\n") || "no matches") + note, ...(taint ? { taint } : {}) };
      }),
  };

  const write: LocalTool = {
    executor: "local",
    spec: {
      name: "fs.write",
      description: "Create or overwrite a text file inside the workspace.",
      inputSchema: jsonSchema(WriteArgs),
      actionClass: "write-local",
    },
    execute: (raw, ctx) =>
      guarded(async () => {
        const a = parseArgs(WriteArgs, raw);
        const bytes = Buffer.byteLength(a.content, "utf8");
        if (bytes > o.maxWriteBytes)
          throw new ToolInputError(`content is ${bytes} bytes; the limit is ${o.maxWriteBytes}`);
        const guard = await guardFor(ctx, o);
        refuseGitInternals(a.path);
        const r = await guard.resolve(a.path);
        refuseGitInternals(r.rel);
        if (r.rel === "") throw new PathDeniedError("cannot write to a root directory");
        if (a.createDirs) await mkdir(dirname(r.real), { recursive: true });
        // No O_TRUNC at open: truncate only after the descriptor has been verified.
        const flags = C.O_WRONLY | C.O_CREAT | (a.overwrite === false ? C.O_EXCL : 0);
        const fh = await openChecked(guard, r.real, flags);
        try {
          await fh.truncate(0);
          await fh.writeFile(a.content, "utf8");
        } finally {
          await fh.close();
        }
        return { content: `wrote ${bytes} bytes to ${r.rel}` };
      }),
  };

  const edit: LocalTool = {
    executor: "local",
    spec: {
      name: "fs.edit",
      description:
        "Edit a text file with exact search-and-replace operations. Every `oldText` must match exactly once " +
        "(unless replaceAll is set). Edits apply in order and all-or-nothing.",
      inputSchema: jsonSchema(EditArgs),
      actionClass: "write-local",
    },
    execute: (raw, ctx) =>
      guarded(async () => {
        const a = parseArgs(EditArgs, raw);
        const guard = await guardFor(ctx, o);
        refuseGitInternals(a.path);
        const r = await guard.resolve(a.path);
        refuseGitInternals(r.rel);
        if (!r.exists) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        const cur = await readText(guard, r.real, o.maxWriteBytes);
        if (cur.truncated) throw new ToolInputError("file is too large to edit");
        let text = cur.text;
        let replaced = 0;
        a.edits.forEach((ed, i) => {
          const n = text.split(ed.oldText).length - 1;
          if (n === 0) throw new ToolInputError(`edit ${i + 1}: oldText not found`);
          if (n > 1 && !ed.replaceAll)
            throw new ToolInputError(
              `edit ${i + 1}: oldText matches ${n} times; add context or set replaceAll`,
            );
          text = text.split(ed.oldText).join(ed.newText);
          replaced += n;
        });
        const bytes = Buffer.byteLength(text, "utf8");
        if (bytes > o.maxWriteBytes) throw new ToolInputError("result would exceed the size limit");
        const fh = await openChecked(guard, r.real, C.O_WRONLY);
        try {
          await fh.truncate(0);
          await fh.writeFile(text, "utf8");
        } finally {
          await fh.close();
        }
        return {
          content: `applied ${a.edits.length} edit(s), ${replaced} replacement(s) in ${r.rel}`,
        };
      }),
  };

  const del: LocalTool = {
    executor: "local",
    spec: {
      name: "fs.delete",
      description:
        "Delete one file (or symbolic link) inside the workspace. Directories are refused.",
      inputSchema: jsonSchema(DeleteArgs),
      actionClass: "write-local",
    },
    execute: (raw, ctx) =>
      guarded(async () => {
        const a = parseArgs(DeleteArgs, raw);
        const guard = await guardFor(ctx, o);
        // Resolve the parent, not the target: deleting a link must remove the link, not what it points at.
        const full = a.path.replace(/[\\/]+$/, "");
        const name = basename(full);
        // The final segment never goes through guard.resolve, so it is checked here.
        if (!name || name === "." || name === "..")
          throw new PathDeniedError("path must name a file");
        // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
        if (/[\u0000-\u001f\u007f]/.test(full))
          throw new PathDeniedError("path contains control characters");
        refuseGitInternals(full);
        const parent = await guard.resolve(dirname(full));
        refuseGitInternals(parent.rel);
        if (!parent.exists) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        const target = join(parent.real, name);
        const st = await lstat(target);
        if (st.isDirectory()) throw new ToolInputError("refusing to delete a directory");
        await unlink(target);
        return { content: `deleted ${parent.rel ? `${parent.rel}/` : ""}${name}` };
      }),
  };

  return [read, list, search, write, edit, del];
}
