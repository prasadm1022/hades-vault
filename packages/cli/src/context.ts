/**
 * Everything the commands take from outside, in one object, so tests can run any command with a
 * scripted person, a fixed clock and a throwaway home. Nothing here is reachable from the command
 * line or the environment: `testKdf` in particular only exists for tests and the demo.
 */
import { execFileSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import type { IntakeApi, IntakeServerOptions, TeacherRunRecord } from "@hades/adapters";
import type { TermsTable } from "@hades/learning";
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

/** A running intake server: resolves `closed` when the agent hangs up. */
export interface IntakeHandle {
  closed: Promise<void>;
  close(): Promise<void>;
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
  /**
   * How `connect` tells an agent to launch this program. Default: `process.execPath` and
   * `process.execArgv` plus this script, which is right under tsx, a bundle and a plain `node`.
   */
  self?: { command: string; args: string[] };
  /** Resolves when the process is asked to stop (SIGINT, SIGTERM). Used by `console` and `vault serve`. */
  stop: () => Promise<void>;
  /** The model for `run`. Default: Anthropic through vaultd's egress, key by handle. */
  makeProvider?: ProviderFactory;
  /** The tools a run is offered. Default: the built-in file, git and fetch tools. */
  makeTools?: (cfg: HadesConfig) => RegisteredTool[];
  /**
   * Role templates, replacing the company's default (org's built-ins plus the department packs).
   * A context that supplies its own roles (the demo, tests) has its own company, so no pack is
   * installed unless `packsRoot` is also given.
   */
  makeRoles?: () => RoleRegistry;
  /**
   * Where the department packs are read from. Default: the packs that ship in this checkout; a
   * bundled `hades.mjs` has none beside it, so there the company runs on the built-in roles and
   * `packs list` and `schedule` say so. A pack that fails the loader's checks stops the command.
   */
  packsRoot?: string;
  /**
   * The skills a run may use: name, the task types each covers and the tools it requires. The
   * site-terms gate reads them to know which runs declare scraping. Default: the installed,
   * verified skills in `<home>/skills`; packs plug theirs in here.
   */
  makeSkills?: () => readonly SkillInUse[] | Promise<readonly SkillInUse[]>;
  /**
   * SOP definitions, for `hades schedule`. Default: those of every pack in `packsRoot`. Only the
   * ones with a `schedule` matter.
   */
  makeSops?: () => readonly SopDefinition[] | Promise<readonly SopDefinition[]>;
  /**
   * The terms table `run --teacher` asks, before a run (may it run unattended?) and after it (may
   * it be recorded for learning?), and the recorder of normal runs asks it about the model that
   * served each one. Default: learning's table, in which no closed provider is approved and the
   * company's own provider has no row, so content is withheld. Counsel's approvals plug in here.
   */
  terms?: TermsTable;
  /**
   * Gets a teacher run, only when the terms table allows recording it. Default: the learning store
   * (sealed with the vault's field key), when `hades learn on` and the passphrase are there; else
   * nothing is kept.
   */
  recordTeacherRun?: (record: TeacherRunRecord) => void | Promise<void>;
  /** How `intake serve` serves MCP. Default: over this process's stdio. */
  serveIntake?: (api: IntakeApi, opts: IntakeServerOptions) => Promise<IntakeHandle>;
  /** Planner/judge model for charters. Default none: charters come from the template. */
  model?: ModelPort;
  commandExists?: (name: string) => boolean;
  nodeVersion?: string;
  /** The installed git's version, like "2.43.0"; `doctor` checks it against the git tool's floor. */
  gitVersion?: () => string | undefined;
}

/** `git --version`, parsed. Undefined when git is missing or says something unexpected. */
export function realGitVersion(): string | undefined {
  try {
    const out = execFileSync("git", ["--version"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return /git version (\d+\.\d+(?:\.\d+)?)/.exec(out)?.[1];
  } catch {
    return undefined;
  }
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

/** MCP over this process's stdin and stdout; stdout is the protocol, so nothing else may use it. */
async function serveOverStdio(api: IntakeApi, opts: IntakeServerOptions): Promise<IntakeHandle> {
  const { serveIntakeOverStdio } = await import("@hades/adapters");
  const server = await serveIntakeOverStdio(api, opts);
  const closed = new Promise<void>((resolve) => {
    server.onclose = resolve;
    // The SDK's stdio transport does not notice the client hanging up; the end of stdin is that.
    process.stdin.once("end", () => void server.close().finally(resolve));
  });
  return { closed, close: () => server.close() };
}

export function defaultContext(): CliContext {
  return {
    io: realIo(),
    env: process.env,
    cwd: process.cwd(),
    now: () => new Date(),
    stop: processStop,
    serveIntake: serveOverStdio,
    nodeVersion: process.versions.node,
    gitVersion: realGitVersion,
  };
}
