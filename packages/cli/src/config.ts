/**
 * The config file and the paths around it. The file holds no secret: paths, a name, and the
 * handle (never the value) of the model key. `doctor` checks that nothing in it looks like a secret.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { SecretHandle } from "@hades/schemas";
import { z } from "zod";
import { CliError, ExitCode } from "./exit";

export const CONFIG_VERSION = 1;

export const HadesConfig = z.strictObject({
  version: z.literal(CONFIG_VERSION),
  createdAt: z.iso.datetime({ offset: true }),
  /** Absolute path of the vault directory. */
  vaultDir: z.string().min(1),
  /** The name decisions are recorded under. Never `org`: org cannot decide for the user. */
  approver: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/)
    .refine((n) => n !== "org", "the approver cannot be org"),
  /** The folder the file tools may touch: the user's own grant, given to vaultd at start. */
  workspace: z.string().min(1).optional(),
  model: z
    .strictObject({
      provider: z.literal("anthropic"),
      model: z.string().min(1),
      /** A handle, resolved by vaultd at the last network hop. */
      secretHandle: SecretHandle,
    })
    .default({
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      secretHandle: "hv-secret://llm/anthropic",
    }),
  /**
   * The learning plane. Off until a person turns it on (`hades learn on`): recording a run needs the
   * vault passphrase, because the trace is sealed with the vault's field key, which only exists
   * while the vault is unlocked. The file holds the switch, never a key.
   */
  learning: z.strictObject({ record: z.boolean() }).default({ record: false }),
});
export type HadesConfig = z.infer<typeof HadesConfig>;

export interface Paths {
  home: string;
  config: string;
  runDir: string;
  orgDb: string;
  skillsDir: string;
  /** Where `hades vault start` records the daemon it started. */
  daemonState: string;
  /** The site-terms register: a reviewed list of hosts a scraping skill may read. Written by people. */
  siteTerms: string;
  /** A finance ledger snapshot, if the company keeps books; `audit check` verifies it. */
  ledger: string;
  /** When each schedule last ran (`hades schedule run-due`). */
  scheduleState: string;
  /** The learning store: run metadata in the clear, trace bodies sealed with the vault's field key. */
  learningDb: string;
  /**
   * The dashboard's timeline (`hades trace`). Separate from the audit chain: losing the last few
   * animation frames is acceptable, losing an audit entry is not.
   */
  traceDb: string;
}

export function resolveHome(env: Record<string, string | undefined>, flag?: string): string {
  const raw = flag ?? env.HADES_HOME ?? join(env.HOME ?? homedir(), ".hades");
  return resolve(raw);
}

export const pathsFor = (home: string): Paths => ({
  home,
  config: join(home, "config.json"),
  runDir: join(home, "run"),
  orgDb: join(home, "org.sqlite"),
  skillsDir: join(home, "skills"),
  daemonState: join(home, "run", "vaultd.json"),
  siteTerms: join(home, "site-terms.json"),
  ledger: join(home, "ledger.json"),
  scheduleState: join(home, "schedule-state.json"),
  learningDb: join(home, "learning.sqlite"),
  traceDb: join(home, "trace.sqlite"),
});

export function readConfig(paths: Paths): HadesConfig {
  if (!existsSync(paths.config)) {
    throw new CliError(
      ExitCode.notInitialised,
      "hades is not set up here yet",
      "Run `hades init` first.",
    );
  }
  try {
    return HadesConfig.parse(JSON.parse(readFileSync(paths.config, "utf8")));
  } catch {
    throw new CliError(
      ExitCode.notInitialised,
      `the config file ${paths.config} is not valid`,
      "Fix or remove it, then run `hades init`.",
    );
  }
}

/** Atomic and private: a temp file in the same directory, mode 0600, then a rename. */
export function writeConfig(paths: Paths, cfg: HadesConfig): void {
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  const tmp = `${paths.config}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(HadesConfig.parse(cfg), null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  renameSync(tmp, paths.config);
  chmodSync(paths.config, 0o600);
}

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}
