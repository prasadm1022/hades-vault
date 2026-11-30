/** Helpers for the tool tests: a temp workspace on the real filesystem and a tool context. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach } from "vitest";
import type { ToolContext } from "../src/index";

export function toolCtx(roots: string[] | undefined, over: Partial<ToolContext> = {}): ToolContext {
  return {
    runId: "run_1",
    employeeId: "emp_1",
    call: { id: "call_1", tool: "x", args: {} },
    authorizedTool: "x",
    constraints: roots ? { roots } : {},
    signal: new AbortController().signal,
    archive: undefined as never,
    ...over,
  };
}

/**
 * A fresh directory tree per test, removed afterwards. `files` maps a relative path to its text,
 * `links` maps a relative path to a link target (absolute, or relative to the link's directory).
 */
export function useTempTree() {
  const made: string[] = [];
  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  return (files: Record<string, string> = {}, links: Record<string, string> = {}) => {
    // realpath: on some systems the temp directory is itself a symlink.
    const base = realpathSync(mkdtempSync(join(tmpdir(), "hv-rt-")));
    made.push(base);
    const root = join(base, "root");
    mkdirSync(root);
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), "OUTSIDE-SECRET\n");
    for (const [rel, text] of Object.entries(files)) {
      const p = join(root, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, text);
    }
    for (const [rel, target] of Object.entries(links)) {
      const p = join(root, rel);
      mkdirSync(dirname(p), { recursive: true });
      symlinkSync(target.replaceAll("$OUTSIDE", outside), p);
    }
    return { base, root, outside };
  };
}
