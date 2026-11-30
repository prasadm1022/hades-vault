import type { CliContext } from "./context";
import type { Paths } from "./config";
import { CliError, ExitCode } from "./exit";

export type OptionSpec = { type: "string" | "boolean"; short?: string; description: string };

export interface Invocation {
  ctx: CliContext;
  json: boolean;
  home: string;
  paths: Paths;
  /** The subcommand, when the command has them. */
  sub: string | undefined;
  positionals: string[];
  values: Record<string, string | boolean | undefined>;
}

export interface Outcome {
  /** What `--json` prints under `result`. */
  data: unknown;
  /** What a person reads. */
  text: string;
  /** Default 0. */
  exit?: number;
}

export interface CommandSpec {
  name: string;
  summary: string;
  usage: string[];
  subcommands?: readonly string[];
  /** Used when the first argument is not a subcommand. */
  defaultSub?: string;
  options?: Record<string, OptionSpec>;
  run(inv: Invocation): Promise<Outcome>;
}

/** Checks the number of positional arguments after the command and subcommand. */
export function argc(inv: Invocation, min: number, max: number, shape: string): string[] {
  const n = inv.positionals.length;
  if (n < min || n > max) {
    throw new CliError(
      ExitCode.usage,
      n < min ? `missing argument: ${shape}` : `too many arguments (expected ${shape})`,
    );
  }
  return inv.positionals;
}

export const str = (inv: Invocation, name: string): string | undefined => {
  const v = inv.values[name];
  return typeof v === "string" ? v : undefined;
};
export const flag = (inv: Invocation, name: string): boolean => inv.values[name] === true;
