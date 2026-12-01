/** `hades skills`, `hades audit verify` and `hades kill`. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { formatAuditReport } from "@hades/packs";
import { Keyring, SkillRegistry } from "@hades/skills";
import { Vault } from "@hades/vault";
import { argc, flag, str, type CommandSpec, type Invocation, type Outcome } from "../command";
import { auditCheckExit, checkAudit } from "../auditcheck";
import { readConfig, type HadesConfig, type Paths } from "../config";
import { CliError, ExitCode } from "../exit";
import { clean } from "../io";
import { table } from "../render";
import { connect } from "../vaultctl";
import { passphraseFor } from "./init";

export const skillsCommand: CommandSpec = {
  name: "skills",
  summary: "list installed skills and whether each still verifies",
  usage: ["skills list"],
  subcommands: ["list"],
  defaultSub: "list",
  async run(inv): Promise<Outcome> {
    argc(inv, 0, 0, "no arguments");
    const { paths } = inv;
    readConfig(paths);
    if (!existsSync(paths.skillsDir)) {
      return { data: { skills: [], skipped: [] }, text: "No skills installed." };
    }
    // No public keys are trusted here yet, so only levels that need no signature can verify.
    const registry = new SkillRegistry({ root: paths.skillsDir, keyring: new Keyring() });
    const entries = await registry.list();
    const { summaries, skipped } = await registry.inspect();
    const ok = new Set(summaries.map((s) => `${s.level}/${s.name}`));
    const rows = entries.map((e) => [
      e.name,
      e.level,
      e.active,
      e.pinned ? "yes" : "no",
      ok.has(`${e.level}/${e.name}`) ? "verified" : "SKIPPED",
    ]);
    const text = rows.length
      ? `${table(["skill", "level", "version", "pinned", "state"], rows)}${
          skipped.length
            ? `\n\n${skipped.length} skill(s) failed verification and are not offered to agents: ${skipped
                .map((s) => `${clean(s.name)} (${clean(s.code)})`)
                .join(", ")}`
            : ""
        }`
      : "No skills installed.";
    return { data: { skills: entries, summaries, skipped }, text };
  },
};

/** `--anchor <seq>:<hash>` as `audit verify` prints it, or undefined. */
function parseAnchor(inv: Invocation): { seq: number; hash: string } | undefined {
  const a = str(inv, "anchor");
  if (a === undefined) return undefined;
  const m = /^(\d{1,12}):([a-f0-9]{64})$/.exec(a);
  if (!m) {
    throw new CliError(
      ExitCode.usage,
      "--anchor is <seq>:<64 hex characters>, as `audit verify` prints it",
    );
  }
  return { seq: Number(m[1]), hash: m[2] as string };
}

/**
 * The log is encrypted, so checking it means unlocking the vault here for the length of the check.
 * A wrong passphrase stays `denied` (5); a vault that cannot be opened for any other reason is
 * `could not run` for `audit check`, whose callers must tell that apart from a failed check.
 */
async function openVaultForAudit(
  inv: Invocation,
  cfg: HadesConfig,
  asCheck: boolean,
): Promise<Vault> {
  const passphrase = await passphraseFor(inv, { confirm: false, prompt: "Vault passphrase: " });
  try {
    return await Vault.open({
      dir: cfg.vaultDir,
      unlock: { passphrase },
      ...(inv.ctx.testKdf ? { unsafeTestKdf: inv.ctx.testKdf } : {}),
    });
  } catch (e) {
    if (!asCheck || (e as { code?: unknown } | null)?.code === "UNLOCK_FAILED") throw e;
    throw new CliError(
      ExitCode.auditError,
      "the audit could not run: the vault could not be opened",
      "Check the vault directory in the config.",
    );
  }
}

const ledgerFileOf = (paths: Paths): string => join(paths.home, "ledger.json");

export const auditCommand: CommandSpec = {
  name: "audit",
  summary: "verify the vault's audit log, or run the deterministic audit checks",
  usage: [
    "audit verify [--anchor <seq>:<hash>] [--passphrase-stdin]",
    "audit check [--anchor <seq>:<hash>] [--passphrase-stdin]",
  ],
  subcommands: ["verify", "check"],
  defaultSub: "verify",
  options: {
    anchor: { type: "string", description: "a head you recorded earlier, to catch a cut-off tail" },
    "passphrase-stdin": { type: "boolean", description: "read the passphrase from stdin" },
  },
  async run(inv): Promise<Outcome> {
    argc(inv, 0, 0, "no arguments");
    const { ctx, paths } = inv;
    const cfg = readConfig(paths);
    const anchor = parseAnchor(inv);
    const vault = await openVaultForAudit(inv, cfg, inv.sub === "check");
    try {
      if (inv.sub === "check") {
        // The four checks of the QA pack, read-only, over this vault and this company. There is
        // no flag to skip, add or reconfigure one: that is the point of running them here.
        const run = await checkAudit(
          { vault, orgDb: paths.orgDb, ledgerFile: ledgerFileOf(paths), anchor },
          ctx.now,
        );
        const { report, coverage, looked } = run;
        const covered =
          "error" in coverage
            ? "vaultd receipt coverage: could not be computed"
            : `vaultd receipt coverage: ${coverage.covered} of ${coverage.externalWrites} external writes`;
        return {
          data: { ...report, coverage, looked },
          text: [
            formatAuditReport(report),
            `Looked at: ${looked.entries ?? "an unreadable number of"} audit entries, ${looked.envelopes} budget envelopes, ${
              looked.ledger === "checked" ? "the ledger snapshot" : "no ledger snapshot (none kept)"
            }.`,
            covered,
          ].join("\n"),
          exit: auditCheckExit(report),
        };
      }
      const r = vault.audit.verifyChain(anchor ? { anchor } : {});
      if (!r.ok) {
        return {
          data: { ok: false, brokenAt: r.brokenAt, reason: r.reason },
          text: `AUDIT CHAIN BROKEN at entry ${r.brokenAt}: ${clean(r.reason)}`,
          exit: ExitCode.tampered,
        };
      }
      const head = vault.audit.latestAnchor();
      return {
        data: { ok: true, entries: r.entries, checkpoints: r.checkpoints, head: head ?? null },
        text: [
          `audit chain verified: ${r.entries} entries, ${r.checkpoints} checkpoints`,
          head ? `head ${head.seq}:${head.hash}  (record it to catch a cut-off tail later)` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      };
    } finally {
      vault.close();
    }
  },
};

export const killCommand: CommandSpec = {
  name: "kill",
  summary: "engage the kill switch: every token dies and none is issued; `kill reset` lifts it",
  usage: ["kill [--reason <text>]", "kill reset [--totp]"],
  subcommands: ["engage", "reset"],
  defaultSub: "engage",
  options: {
    reason: { type: "string", description: "why, for the audit log" },
    totp: {
      type: "boolean",
      description: "(reset) give a one-time code instead of the passphrase",
    },
    by: { type: "string", description: "(reset) the name the reset is recorded under" },
  },
  async run(inv): Promise<Outcome> {
    argc(inv, 0, 0, "no arguments");
    const { ctx, paths } = inv;
    const cfg = readConfig(paths);
    const c = await connect(paths, { console: true });
    try {
      const api = c.console;
      if (!api) throw new CliError(ExitCode.failure, "no console endpoint");
      if (inv.sub === "engage") {
        // Stopping is always allowed and needs no proof: the safe direction.
        const reason = (str(inv, "reason") ?? "kill switch engaged from the CLI").slice(0, 500);
        await api.killAll(reason);
        const s = await api.killState();
        return {
          data: { engaged: s.killed, epoch: s.epoch },
          text: `Kill switch engaged (epoch ${s.epoch}). Every token is revoked; none will be issued until \`hades kill reset\`.`,
        };
      }
      if (!ctx.io.interactive) {
        throw new CliError(
          ExitCode.denied,
          "resetting the kill switch needs a person at a terminal",
          "Run `hades kill reset` yourself.",
        );
      }
      const by = str(inv, "by") ?? cfg.approver;
      const totp = flag(inv, "totp");
      const secret = await ctx.io.readSecret(
        totp ? "One-time code: " : `Passphrase to reset as ${by}: `,
      );
      await api.resetKill(
        by,
        totp
          ? { method: "totp", code: secret.trim() }
          : { method: "passphrase", passphrase: secret },
      );
      return {
        data: { engaged: false },
        text: "Kill switch reset. Tokens from before the kill stay dead; new ones can be issued.",
      };
    } finally {
      c.close();
    }
  },
};
