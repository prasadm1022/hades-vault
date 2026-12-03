/** `hades init` and `hades doctor`. */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { SqliteOrgStore } from "@hades/org";
import { Vault, scrub } from "@hades/vault";
import { argc, flag, str, type CommandSpec, type Invocation, type Outcome } from "../command";
import {
  HadesConfig,
  CONFIG_VERSION,
  ensureDir,
  readConfig,
  writeConfig,
  type Paths,
} from "../config";
import { commandOnPath } from "../context";
import { CliError, ExitCode } from "../exit";
import { daemonStatus, connect } from "../vaultctl";

export const MIN_PASSPHRASE_CHARS = 12;

/** Passphrase from the first line of stdin when asked to, otherwise typed twice at the terminal. */
export async function passphraseFor(
  inv: Invocation,
  o: { confirm: boolean; prompt: string },
): Promise<string> {
  const { io } = inv.ctx;
  if (flag(inv, "passphrase-stdin")) {
    const line = await io.readStdinLine();
    if (!line) throw new CliError(ExitCode.usage, "no passphrase on stdin");
    return line;
  }
  if (!io.interactive) {
    throw new CliError(
      ExitCode.usage,
      "there is no terminal to ask for a passphrase",
      "Run it in a terminal, or pass --passphrase-stdin and pipe the passphrase in.",
    );
  }
  const first = await io.readSecret(o.prompt);
  if (o.confirm && (await io.readSecret("Repeat the passphrase: ")) !== first) {
    throw new CliError(ExitCode.usage, "the two passphrases are different; nothing was created");
  }
  return first;
}

export const initCommand: CommandSpec = {
  name: "init",
  summary: "create a vault and a config; the recovery key is printed once",
  usage: ["init [--vault-dir <dir>] [--approver <name>] [--workspace <dir>] [--passphrase-stdin]"],
  options: {
    "vault-dir": { type: "string", description: "where the vault lives (default <home>/vault)" },
    approver: { type: "string", description: "the name your decisions are recorded under (ceo)" },
    workspace: { type: "string", description: "the folder the file tools may touch" },
    "passphrase-stdin": { type: "boolean", description: "read the passphrase from stdin" },
  },
  async run(inv): Promise<Outcome> {
    argc(inv, 0, 0, "no arguments");
    const { ctx, paths } = inv;
    if (existsSync(paths.config)) {
      throw new CliError(
        ExitCode.failure,
        `hades is already set up at ${paths.home}`,
        "Nothing was changed.",
      );
    }
    const vaultDir = resolve(str(inv, "vault-dir") ?? join(paths.home, "vault"));
    const workspace = str(inv, "workspace");
    const draft = {
      version: CONFIG_VERSION,
      createdAt: ctx.now().toISOString(),
      vaultDir,
      approver: str(inv, "approver") ?? "ceo",
      ...(workspace ? { workspace: resolve(ctx.cwd, workspace) } : {}),
    };
    const parsed = HadesConfig.safeParse(draft);
    if (!parsed.success) {
      throw new CliError(ExitCode.usage, `invalid setting: ${parsed.error.issues[0]?.message}`);
    }
    const passphrase = await passphraseFor(inv, {
      confirm: true,
      prompt: `Choose a vault passphrase (${MIN_PASSPHRASE_CHARS}+ characters): `,
    });
    if ([...passphrase].length < MIN_PASSPHRASE_CHARS) {
      throw new CliError(
        ExitCode.usage,
        `the passphrase must be at least ${MIN_PASSPHRASE_CHARS} characters; nothing was created`,
      );
    }
    ensureDir(paths.home);
    ensureDir(paths.runDir);
    ensureDir(paths.skillsDir);
    // The vault first, the config last: a failure leaves no config pointing at nothing.
    const { vault, recoveryKey } = await Vault.create({
      dir: vaultDir,
      passphrase,
      ...(ctx.testKdf ? { unsafeTestKdf: ctx.testKdf } : {}),
    });
    vault.close();
    writeConfig(paths, parsed.data);
    const data = { home: paths.home, vaultDir, config: paths.config, recoveryKey };
    const text = [
      `Created a vault at ${vaultDir}`,
      `Config (no secrets): ${paths.config}`,
      "",
      "RECOVERY KEY. It is shown once and stored nowhere. Write it down and keep it offline:",
      "",
      `    ${recoveryKey}`,
      "",
      "Without the passphrase or this key the vault cannot be opened, and nobody can recover it.",
      "",
      'Next: hades vault start, then hades demo (offline, no API key) or hades goal "..."',
    ].join("\n");
    return { data, text };
  },
};

type Status = "ok" | "warn" | "fail";
interface Check {
  id: string;
  status: Status;
  detail: string;
}

const MARK: Record<Status, string> = { ok: "ok  ", warn: "warn", fail: "FAIL" };

function modeOf(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return undefined;
  }
}

export const doctorCommand: CommandSpec = {
  name: "doctor",
  summary: "check this machine, the config, the vault and vaultd",
  usage: ["doctor"],
  async run(inv): Promise<Outcome> {
    argc(inv, 0, 0, "no arguments");
    const { ctx, paths } = inv;
    const checks: Check[] = [];
    const add = (id: string, status: Status, detail: string): void => {
      checks.push({ id, status, detail });
    };
    const node = ctx.nodeVersion ?? process.versions.node;
    add(
      "node",
      Number(node.split(".")[0]) >= 22 ? "ok" : "fail",
      Number(node.split(".")[0]) >= 22
        ? `Node ${node}`
        : `Node ${node}; version 22 or newer is needed`,
    );
    try {
      new SqliteOrgStore(":memory:").close();
      add("sqlite", "ok", "node:sqlite works");
    } catch {
      add("sqlite", "fail", "node:sqlite is not available in this Node build");
    }
    let notInitialised = false;
    let cfg: HadesConfig | undefined;
    try {
      cfg = readConfig(paths);
      add("config", "ok", paths.config);
    } catch (e) {
      notInitialised = true;
      add(
        "config",
        "fail",
        e instanceof CliError ? `${e.message}. ${e.hint ?? ""}`.trim() : "unreadable",
      );
    }
    if (cfg) await vaultChecks(inv, paths, cfg, add);
    add(
      "git",
      commandOnPath("git", ctx.env) ? "ok" : "warn",
      commandOnPath("git", ctx.env)
        ? "git is on PATH"
        : "git is not on PATH; the git tool will not work",
    );
    // The git tool needs git 2.38 for safe.bareRepository (finding F15) and refuses to run without it.
    const gitVersion = commandOnPath("git", ctx.env) ? ctx.gitVersion?.() : undefined;
    if (gitVersion !== undefined) {
      const [major = 0, minor = 0] = gitVersion.split(".").map(Number);
      const fine = major > 2 || (major === 2 && minor >= 38);
      add(
        "git-version",
        fine ? "ok" : "warn",
        fine
          ? `git ${gitVersion}`
          : `git ${gitVersion} is older than 2.38: the git tool refuses to run (safe.bareRepository)`,
      );
    }
    add(
      "docker",
      commandOnPath("docker", ctx.env) ? "ok" : "warn",
      commandOnPath("docker", ctx.env)
        ? "docker is on PATH (needed for a sandbox)"
        : "no docker: commands run without a sandbox, so each one needs your approval",
    );
    const count = (s: Status): number => checks.filter((c) => c.status === s).length;
    const summary = { ok: count("ok"), warnings: count("warn"), failures: count("fail") };
    const exit =
      summary.failures === 0
        ? ExitCode.ok
        : notInitialised
          ? ExitCode.notInitialised
          : ExitCode.failure;
    const text = [
      ...checks.map((c) => `[${MARK[c.status]}] ${c.id.padEnd(16)}${c.detail}`),
      "",
      `${summary.ok} ok, ${summary.warnings} warning(s), ${summary.failures} failure(s)`,
    ].join("\n");
    return { data: { checks, summary }, text, exit };
  },
};

async function vaultChecks(
  inv: Invocation,
  paths: Paths,
  cfg: HadesConfig,
  add: (id: string, status: Status, detail: string) => void,
): Promise<void> {
  if (process.platform !== "win32") {
    const loose = [paths.home, paths.config, cfg.vaultDir]
      .map((p) => [p, modeOf(p)] as const)
      .filter(([, m]) => m !== undefined && (m & 0o077) !== 0);
    add(
      "permissions",
      loose.length === 0 ? "ok" : "warn",
      loose.length === 0
        ? "home, config and vault are private to you"
        : `group or world can access: ${loose.map(([p]) => p).join(", ")}`,
    );
  }
  add(
    "vault",
    existsSync(join(cfg.vaultDir, "keystore.json")) ? "ok" : "fail",
    existsSync(join(cfg.vaultDir, "keystore.json"))
      ? cfg.vaultDir
      : `no keystore in ${cfg.vaultDir}`,
  );
  // The config must hold no secret; the scrubber is the same one that guards logs.
  const text = readFileSync(paths.config, "utf8");
  add(
    "config-secrets",
    scrub(text) === text ? "ok" : "warn",
    scrub(text) === text
      ? "nothing in the config looks like a secret"
      : "something in the config looks like a secret; remove it",
  );
  const st = await daemonStatus(paths);
  if (!st.running) {
    add(
      "vaultd",
      "warn",
      st.stale
        ? "not running (a stale state file was left behind); `hades vault start`"
        : "not running; `hades vault start`",
    );
  } else {
    add("vaultd", "ok", `running, pid ${st.state?.pid}`);
    try {
      const c = await connect(paths, { console: true });
      try {
        const k = await c.console?.killState();
        add(
          "kill-switch",
          k?.killed ? "warn" : "ok",
          k?.killed ? "ENGAGED: no new work can start; `hades kill reset`" : "not engaged",
        );
      } finally {
        c.close();
      }
    } catch {
      add("kill-switch", "warn", "could not read the kill switch");
    }
  }
  add(
    "org-db",
    "ok",
    existsSync(paths.orgDb) ? paths.orgDb : "not created yet (the first goal creates it)",
  );
}
