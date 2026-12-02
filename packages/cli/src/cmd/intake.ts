/** `hades intake serve`: the goal-intake MCP server over stdio, for a coding agent to launch. */
import { argc, str, type CommandSpec, type Outcome } from "../command";
import { openCompany } from "../company";
import { readConfig } from "../config";
import { CliError, ExitCode } from "../exit";
import { intakeApiFor } from "../intake";
import { connect } from "../vaultctl";

export const intakeCommand: CommandSpec = {
  name: "intake",
  summary: "serve the goal-intake MCP server over stdio for a coding agent (drafts only, tainted)",
  usage: ["intake serve [--max-drafts <n>]"],
  // No default subcommand: a bare `hades intake` is a usage error, never a server.
  subcommands: ["serve"],
  options: {
    "max-drafts": {
      type: "string",
      description: "drafts one connection may submit before it is refused (10)",
    },
  },
  async run(inv): Promise<Outcome> {
    argc(inv, 0, 0, "no arguments");
    const { ctx, paths } = inv;
    // Stdout belongs to the MCP protocol: a JSON result printed there would corrupt it.
    if (inv.json) {
      throw new CliError(
        ExitCode.usage,
        "intake serve takes no --json: stdout is the MCP protocol",
      );
    }
    readConfig(paths);
    const maxText = str(inv, "max-drafts");
    const max = maxText === undefined ? 10 : Number(maxText);
    if (!Number.isInteger(max) || max < 1 || max > 100) {
      throw new CliError(ExitCode.usage, "--max-drafts is a number from 1 to 100");
    }
    if (!ctx.serveIntake) throw new CliError(ExitCode.failure, "this build cannot serve MCP");
    // A process an agent talks to gets the runtime endpoint only, never the console's.
    const c = await connect(paths, { console: false });
    const company = openCompany(
      ctx,
      paths,
      {
        approvals: c.runtime.ports.approvals,
        audit: c.runtime.ports.audit,
        ...(ctx.model ? { model: ctx.model } : {}),
      },
      ctx.makeRoles ? { roles: ctx.makeRoles() } : {},
    );
    try {
      const served = await ctx.serveIntake(
        intakeApiFor(company, (m) => ctx.io.err(`hades intake: ${m}\n`)),
        { maxSubmissions: max },
      );
      ctx.io.err(
        "hades intake: serving on stdio, drafts only. Stop with Ctrl-C or by closing stdin.\n",
      );
      await Promise.race([served.closed, ctx.stop()]);
      await served.close();
    } finally {
      company.close();
      c.close();
    }
    return { data: { served: true }, text: "" };
  },
};
