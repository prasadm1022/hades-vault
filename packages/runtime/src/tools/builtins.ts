import type { SandboxPolicy } from "../sandbox";
import { createExecTool, type ExecToolOptions } from "./exec";
import { createFsTools, type FsToolOptions } from "./fs";
import { createGhTool, type GhToolOptions } from "./gh";
import { createGitTool, type GitToolOptions } from "./git";
import { createMemoryTools, type MemoryStore } from "./memory";
import { createNetFetchTool } from "./net";
import { ToolRegistry, type RegisteredTool } from "./registry";

export interface BuiltinToolOptions {
  fs?: FsToolOptions;
  git?: GitToolOptions | false;
  gh?: GhToolOptions | false;
  /** Omit to leave `exec.run` out; every exec needs a policy so it cannot run silently. */
  sandbox?: SandboxPolicy;
  exec?: Omit<ExecToolOptions, "policy">;
  memory?: MemoryStore;
  /** Default true. */
  netFetch?: boolean;
}

/** The standard tool set. Names match vaultd's default catalog. */
export function createBuiltinTools(o: BuiltinToolOptions = {}): RegisteredTool[] {
  const tools: RegisteredTool[] = [...createFsTools(o.fs)];
  if (o.git !== false) tools.push(createGitTool(o.git ?? {}));
  if (o.gh !== false) tools.push(createGhTool(o.gh ?? {}));
  if (o.netFetch !== false) tools.push(createNetFetchTool());
  if (o.memory) tools.push(...createMemoryTools(o.memory));
  if (o.sandbox) tools.push(createExecTool({ ...o.exec, policy: o.sandbox }));
  return tools;
}

export const createBuiltinRegistry = (o: BuiltinToolOptions = {}): ToolRegistry =>
  new ToolRegistry(createBuiltinTools(o));
