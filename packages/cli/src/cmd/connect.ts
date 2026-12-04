/**
 * `hades connect`: put the intake MCP server in front of a coding agent, and write the rule that
 * says which prompts belong to the company.
 *
 * Nothing here decides anything: it writes a client's own config (or prints it) and a managed
 * block in the file the agent reads at the start of a session. The server it registers is the
 * three-tool intake of HV-060, so the link cannot widen what an agent may do.
 *
 * The registration is built from this program, not from a hard-coded install path, so the same
 * command works from a checkout under tsx, from the bundled `hades.mjs`, and from a linked install.
 */
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  LinkError,
  SERVER_NAME,
  codexToml,
  hadesMcpEntry,
  instructionBlock,
  mergeInstructionBlock,
  mergeMcpJson,
  type AgentTarget,
  type McpServerEntry,
  type MergeResult,
} from "@hades/adapters";
import { argc, flag, str, type CommandSpec, type Invocation, type Outcome } from "../command";
import { readConfig } from "../config";
import type { CliContext } from "../context";
import { CliError, ExitCode } from "../exit";
import { daemonStatus } from "../vaultctl";

/** `json` is not a client: it prints the same entry for any other MCP client a person uses. */
const TARGETS = [...(["claude-code", "codex", "qoder"] as const), "json"] as const;
type Target = (typeof TARGETS)[number];

const LABEL: Record<Target, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  qoder: "Qoder",
  json: "any MCP client",
};

/** The instruction file each client reads at the start of a session. */
const INSTRUCTIONS_FILE: Record<AgentTarget, string> = {
  "claude-code": "CLAUDE.md",
  codex: "AGENTS.md",
  qoder: "AGENTS.md",
};

interface Planned {
  file: string;
  path: string;
  result: MergeResult;
}

/** This program again, as the client should launch it. */
function selfCommand(ctx: CliContext): { command: string; args: string[] } {
  if (ctx.self) return ctx.self;
  const script = process.argv[1];
  if (!script) throw new CliError(ExitCode.failure, "cannot tell which program to register");
  return { command: process.execPath, args: [...process.execArgv, script] };
}

const readOptional = (p: string): string | undefined =>
  existsSync(p) ? readFileSync(p, "utf8") : undefined;

/** Where Codex keeps its config. Only printed: nothing under the user's home is written. */
function codexConfig(ctx: CliContext): string {
  const dir = ctx.env.HOME ?? ctx.env.USERPROFILE ?? homedir();
  return join(ctx.env.CODEX_HOME ?? join(dir, ".codex"), "config.toml");
}

/** The files a target needs. `json` and `--print` write none of them. */
function plannedFiles(target: AgentTarget, project: string, entry: McpServerEntry): Planned[] {
  const plan: Planned[] = [];
  const add = (file: string, result: MergeResult): void => {
    plan.push({ file, path: join(project, file), result });
  };
  // Claude Code and Qoder both accept the workspace-level stdio entry; Codex keeps its servers in
  // its own config, so its entry is printed instead (see `codexConfig`).
  if (target === "claude-code" || target === "qoder") {
    const p = join(project, ".mcp.json");
    add(".mcp.json", mergeMcpJson(readOptional(p), entry));
  }
  const file = INSTRUCTIONS_FILE[target];
  add(file, mergeInstructionBlock(readOptional(join(project, file)), instructionBlock()));
  return plan;
}

function printFor(target: Target, entry: McpServerEntry, ctx: CliContext): string {
  // Codex's file is TOML and lives outside the project; every other client takes the same JSON.
  if (target === "codex") {
    return [`# Add this to ${codexConfig(ctx)}:`, "", codexToml(entry), ""].join("\n");
  }
  return `${JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2)}\n`;
}

function writeResult(plan: Planned[], project: string, target: Target): string {
  const width = Math.max(...plan.map((p) => p.file.length));
  const rows = plan.map((p) => {
    const mark = p.result.changed ? "wrote    " : "unchanged";
    return `  ${p.file.padEnd(width)}  ${mark}`;
  });
  return [`Linked ${SERVER_NAME} to ${LABEL[target]} in ${project}`, "", ...rows, ""].join("\n");
}

function nextSteps(vaultd: { running: boolean; pid?: number }, target: Target): string {
  const lines: string[] = [];
  lines.push(
    vaultd.running
      ? `vaultd is running${vaultd.pid === undefined ? "" : ` (pid ${vaultd.pid})`}.`
      : "vaultd is not running: start it with `hades vault start` before the agent asks for anything.",
  );
  if (target === "qoder")
    lines.push(
      "Qoder: if it does not read .mcp.json at the folder's root, paste the entry `hades connect" +
        " json` prints into its MCP settings.",
    );
  lines.push(
    `Restart ${LABEL[target]} in that folder and give it a prompt. Work it starts is a draft until ` +
      "a person confirms it: the card appears in the Hades console, and `hades trace` shows the " +
      "company.",
  );
  return lines.join("\n");
}

export const connectCommand: CommandSpec = {
  name: "connect",
  summary:
    "link a coding agent to Hades: register the intake server and the rule that work goes through it",
  usage: ["connect claude-code|codex|qoder [--project <dir>] [--print]", "connect json"],
  // No default subcommand: the client decides the file, and guessing one would write the wrong one.
  subcommands: TARGETS,
  options: {
    project: { type: "string", description: "the folder the agent works in (default: this one)" },
    print: { type: "boolean", description: "print what would be written; write nothing" },
  },
  async run(inv: Invocation): Promise<Outcome> {
    argc(inv, 0, 0, "no extra arguments");
    const sub = inv.sub;
    if (sub === undefined || !TARGETS.includes(sub as Target))
      throw new CliError(ExitCode.usage, `connect needs one of: ${TARGETS.join(", ")}`);
    const target = sub as Target;
    const { ctx, paths } = inv;
    // A link points at this home: without a config it would point a client at a vault that is not
    // there, and the agent would get a refused tool call with no explanation it could act on.
    readConfig(paths);
    const project = resolve(ctx.cwd, str(inv, "project") ?? ".");
    if (!existsSync(project) || !statSync(project).isDirectory())
      throw new CliError(ExitCode.usage, `no folder at ${project}`);
    const entry = hadesMcpEntry(selfCommand(ctx), paths.home);
    const st = await daemonStatus(paths);

    if (target === "json" || flag(inv, "print")) {
      const text = printFor(target, entry, ctx);
      return { data: { target, project, entry, printed: true }, text };
    }

    let plan: Planned[];
    try {
      plan = plannedFiles(target as AgentTarget, project, entry);
    } catch (e) {
      if (e instanceof LinkError) throw new CliError(ExitCode.failure, e.message, e.hint);
      throw e;
    }
    // Only a file whose content changes is written: an unchanged file keeps its mtime and does not
    // show up in `git status` on the second run.
    for (const p of plan) if (p.result.changed) writeFileSync(p.path, p.result.text);

    const text = [
      writeResult(plan, project, target),
      ...(target === "codex"
        ? [
            "Codex keeps its servers outside the project. Add this table to",
            `${codexConfig(ctx)}:`,
            "",
            codexToml(entry),
            "",
          ]
        : []),
      nextSteps({ running: st.running, pid: st.state?.pid }, target),
      "",
    ].join("\n");
    return {
      data: {
        target,
        project,
        entry,
        files: plan.map((p) => ({ path: p.path, changed: p.result.changed })),
        vaultd: st.running,
      },
      text,
    };
  },
};
