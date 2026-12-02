/**
 * Everything the commands take from outside, in one object, so tests can run any command with a
 * scripted person, a fixed clock and a throwaway home. Nothing here is reachable from the command
 * line or the environment: `testKdf` in particular only exists for tests and the demo.
 */
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import type { ModelPort } from "@hades/schemas";
import type { PricingTable, Provider, RegisteredTool } from "@hades/runtime";
import type { RoleRegistry, SopDefinition } from "@hades/org";
import type { unsafeTestKdfParams } from "@hades/vault";
import type { VaultClient } from "@hades/vaultd";
import type { HadesConfig } from "./config";
import { realIo, type CliIo } from "./io";
import type { SkillInUse } from "./scrape";

export interface ProviderChoice {
  provider: Provider;
  /** The model name sent to the provider; it must be in the pricing table. */
  model: string;
  pricing?: PricingTable;
}

export type ProviderFactory = (cfg: HadesConfig, runtime: VaultClient) => ProviderChoice;

export interface CliContext {
  io: CliIo;
  env: Record<string, string | undefined>;
  cwd: string;
  now: () => Date;
  /** TEST ONLY: fast Argon2id parameters for vaults made or opened in tests and the demo. */
  testKdf?: typeof unsafeTestKdfParams;
  /** How `vault start` launches the daemon. Default: this program again, as `vault serve`. */
  daemon?: { command: string; args: string[] };
  /** Resolves when the process is asked to stop (SIGINT, SIGTERM). Used by `console` and `vault serve`. */
  stop: () => Promise<void>;
  /** The model for `run`. Default: Anthropic through vaultd's egress, key by handle. */
  makeProvider?: ProviderFactory;
  /** The tools a run is offered. Default: the built-in file, git and fetch tools. */
  makeTools?: (cfg: HadesConfig) => RegisteredTool[];
  /** Role templates. Default: org's built-ins; packs register theirs here. */
  makeRoles?: () => RoleRegistry;
  /**
   * The skills a run may use: name, the task types each covers and the tools it requires. The
   * site-terms gate reads them to know which runs declare scraping. Default: the installed,
   * verified skills in `<home>/skills`; packs plug theirs in here.
   */
  makeSkills?: () => readonly SkillInUse[] | Promise<readonly SkillInUse[]>;
  /**
   * SOP definitions, for `hades schedule`. Default: every pack that ships in this checkout. Only
   * the ones with a `schedule` matter.
   */
  makeSops?: () => readonly SopDefinition[] | Promise<readonly SopDefinition[]>;
  /** Planner/judge model for charters. Default none: charters come from the template. */
  model?: ModelPort;
  commandExists?: (name: string) => boolean;
  nodeVersion?: string;
}

/** Is `name` an executable file on PATH? No process is started. */
export function commandOnPath(name: string, env: Record<string, string | undefined>): boolean {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      // keep looking
    }
  }
  return false;
}

let stopPromise: Promise<void> | undefined;
const processStop = (): Promise<void> =>
  (stopPromise ??= new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  }));

export function defaultContext(): CliContext {
  return {
    io: realIo(),
    env: process.env,
    cwd: process.cwd(),
    now: () => new Date(),
    stop: processStop,
    nodeVersion: process.versions.node,
  };
}
