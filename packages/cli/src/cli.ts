/**
 * Argument parsing, dispatch and output. One place decides how every command prints (`--json` or
 * text), how errors map to exit codes, and that nothing but a message written by this repository
 * ever reaches the terminal from an error.
 */
import { parseArgs } from "node:util";
import { ZodError } from "zod";
import type { CommandSpec, Invocation, Outcome, OptionSpec } from "./command";
import { pathsFor, resolveHome } from "./config";
import type { CliContext } from "./context";
import { CliError, ExitCode, exitName } from "./exit";
import { clean } from "./io";
import { COMMANDS } from "./commands";
import { scrub } from "@hades/vault";

declare const __HADES_VERSION__: string | undefined;
export const VERSION = typeof __HADES_VERSION__ === "string" ? __HADES_VERSION__ : "0.0.0-dev";

const GLOBAL: Record<string, OptionSpec> = {
  json: { type: "boolean", description: "print one JSON document instead of text" },
  home: { type: "string", description: "use this directory instead of ~/.hades (or $HADES_HOME)" },
  help: { type: "boolean", short: "h", description: "show help" },
  version: { type: "boolean", short: "V", description: "show the version" },
};

const toParseArgs = (o: Record<string, OptionSpec>) =>
  Object.fromEntries(
    Object.entries(o).map(([k, v]) => [
      k,
      { type: v.type, ...(v.short ? { short: v.short } : {}) } as const,
    ]),
  );

/** Library errors whose messages are written by this repository for people, and carry no secret. */
const SAFE_ERRORS = new Set([
  "OrgError",
  "VaultdError",
  "TokenError",
  "GrantError",
  "ApprovalError",
  "ReceiptError",
  "StepUpError",
  "KillSwitchError",
  "EgressError",
  "QuarantineError",
  "ApiError",
  "VaultError",
  "SkillError",
]);

export function toCliError(e: unknown): CliError {
  if (e instanceof CliError) return e;
  const name = e instanceof Error ? e.name : "";
  const code = (e as { code?: unknown } | null)?.code;
  const message = e instanceof Error ? clean(e.message) : "";
  if (SAFE_ERRORS.has(name) && typeof code === "string") {
    switch (code) {
      case "step-up":
        return new CliError(ExitCode.denied, message);
      case "killed":
        return new CliError(
          ExitCode.denied,
          "the kill switch is engaged",
          "Reset it with `hades kill reset`.",
        );
      case "unavailable":
      case "timeout":
        return new CliError(
          ExitCode.unavailable,
          "vaultd is not reachable",
          "Start it with `hades vault start`.",
        );
      case "UNLOCK_FAILED":
        return new CliError(ExitCode.denied, "wrong passphrase, or the keystore is damaged");
      default:
        return new CliError(ExitCode.failure, message);
    }
  }
  if (e instanceof ZodError) {
    return new CliError(ExitCode.failure, `invalid input: ${clean(e.issues[0]?.message ?? "")}`);
  }
  return new CliError(ExitCode.failure, "unexpected failure", "Set HADES_DEBUG=1 for detail.");
}

function helpFor(spec: CommandSpec): string {
  const opts = Object.entries({ ...spec.options, ...GLOBAL })
    .map(
      ([k, v]) =>
        `  ${v.short ? `-${v.short}, ` : "    "}--${k}${v.type === "string" ? " <value>" : ""}`.padEnd(
          30,
        ) + v.description,
    )
    .join("\n");
  return `hades ${spec.name}: ${spec.summary}\n\nUsage:\n${spec.usage.map((u) => `  hades ${u}`).join("\n")}\n\nOptions:\n${opts}\n`;
}

export function topHelp(): string {
  const rows = COMMANDS.map((c) => `  ${c.name.padEnd(11)}${c.summary}`).join("\n");
  return `hades ${VERSION}: an AI company you direct as CEO, with a vault that holds every key.\n\nUsage:\n  hades <command> [options]\n\nCommands:\n${rows}\n\nEvery command takes --json. Run \`hades <command> --help\` for its options.\nExit codes: 0 ok, 1 failure, 2 usage, 3 not set up, 4 vaultd unavailable, 5 denied,\n6 audit chain broken, 7 waiting on you, 8 an audit check failed, 9 one could not run,\n130 interrupted.\nPre-release software with no external security review.\n`;
}

interface Split {
  command: string | undefined;
  rest: string[];
  json: boolean;
  help: boolean;
  version: boolean;
}

/** Leading global flags, then the command; everything after it is parsed by that command. */
function split(argv: string[]): Split {
  const out: Split = { command: undefined, rest: [], json: false, help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i] as string;
    if (t === "--json") out.json = true;
    else if (t === "--help" || t === "-h") out.help = true;
    else if (t === "--version" || t === "-V") out.version = true;
    else if (t === "--home") i++;
    else if (t.startsWith("--home=")) continue;
    else if (t.startsWith("-")) throw new CliError(ExitCode.usage, `unknown option ${clean(t)}`);
    else {
      out.command = t;
      out.rest = argv.slice(i + 1);
      // The command's own parse also sees --json and --home placed before it.
      out.json ||= argv.slice(0, i).includes("--json");
      return out;
    }
  }
  return out;
}

function homeFlag(argv: string[]): string | undefined {
  const i = argv.indexOf("--home");
  if (i >= 0) return argv[i + 1];
  return argv.find((a) => a.startsWith("--home="))?.slice(7);
}

export async function runCli(argv: string[], ctx: CliContext): Promise<number> {
  let json = false;
  let label = "hades";
  try {
    const s = split(argv);
    json = s.json || s.rest.includes("--json");
    if (s.version && !s.command) {
      ctx.io.out(
        json ? `${JSON.stringify({ ok: true, result: { version: VERSION } })}\n` : `${VERSION}\n`,
      );
      return ExitCode.ok;
    }
    if (!s.command) {
      ctx.io.out(topHelp());
      return s.help ? ExitCode.ok : ExitCode.usage;
    }
    const spec = COMMANDS.find((c) => c.name === s.command);
    if (!spec)
      throw new CliError(
        ExitCode.usage,
        `unknown command ${clean(s.command)}`,
        "Run `hades --help`.",
      );
    label = spec.name;

    let parsed;
    try {
      parsed = parseArgs({
        args: s.rest,
        options: toParseArgs({ ...GLOBAL, ...spec.options }),
        allowPositionals: true,
        strict: true,
      });
    } catch (e) {
      throw new CliError(ExitCode.usage, clean(e instanceof Error ? e.message : "bad arguments"));
    }
    const values = parsed.values as Record<string, string | boolean | undefined>;
    if (s.help || values.help) {
      ctx.io.out(helpFor(spec));
      return ExitCode.ok;
    }
    json = json || values.json === true;
    const positionals = [...parsed.positionals];
    let sub: string | undefined;
    if (spec.subcommands) {
      if (positionals[0] !== undefined && spec.subcommands.includes(positionals[0])) {
        sub = positionals.shift();
      } else if (spec.defaultSub) sub = spec.defaultSub;
      else {
        throw new CliError(
          ExitCode.usage,
          `${spec.name} needs one of: ${spec.subcommands.join(", ")}`,
        );
      }
      label = `${spec.name}${sub && sub !== spec.defaultSub ? ` ${sub}` : ""}`;
    }
    const home = resolveHome(ctx.env, (values.home as string | undefined) ?? homeFlag(argv));
    const inv: Invocation = { ctx, json, home, paths: pathsFor(home), sub, positionals, values };
    const outcome: Outcome = await spec.run(inv);
    const code = outcome.exit ?? ExitCode.ok;
    ctx.io.out(
      json
        ? `${JSON.stringify({ ok: code === ExitCode.ok, exit: code, command: label, result: outcome.data })}\n`
        : outcome.text === "" || outcome.text.endsWith("\n")
          ? outcome.text
          : `${outcome.text}\n`,
    );
    return code;
  } catch (e) {
    return report(e, json, label, ctx);
  }
}

function report(e: unknown, json: boolean, label: string, ctx: CliContext): number {
  const err = toCliError(e);
  if (ctx.env.HADES_DEBUG === "1" && e instanceof Error) {
    // Through the scrubber: a stack is still text that could carry something it should not.
    ctx.io.err(`${scrub(e.stack ?? e.message)}\n`);
  }
  if (json) {
    ctx.io.out(
      `${JSON.stringify({
        ok: false,
        command: label,
        error: {
          code: exitName(err.exit),
          exit: err.exit,
          message: err.message,
          ...(err.hint ? { hint: err.hint } : {}),
        },
      })}\n`,
    );
  } else {
    ctx.io.err(`hades: ${err.message}\n${err.hint ? `  ${err.hint}\n` : ""}`);
  }
  return err.exit;
}
