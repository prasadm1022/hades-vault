/** `hades vault start|stop|status|serve` and `hades console`. */
import { resolve } from "node:path";
import { listenConsole } from "@hades/console";
import { scrub } from "@hades/vault";
import { argc, flag, str, type CommandSpec, type Outcome } from "../command";
import { budgetView, openCompany, reconcile, describeApplied } from "../company";
import { readConfig } from "../config";
import { CliError, ExitCode } from "../exit";
import { connect, daemonStatus, serveDaemon, startDaemon, stopDaemon } from "../vaultctl";
import { describeEndpoint } from "../state";
import { passphraseFor } from "./init";

export const vaultCommand: CommandSpec = {
  name: "vault",
  summary: "start, stop and inspect vaultd, the process that holds every key",
  usage: [
    "vault start [--passphrase-stdin] [--workspace <dir>] [--tcp]",
    "vault stop",
    "vault status",
  ],
  subcommands: ["start", "stop", "status", "serve"],
  options: {
    "passphrase-stdin": { type: "boolean", description: "read the passphrase from stdin" },
    workspace: { type: "string", description: "the folder the file tools may touch (your grant)" },
    tcp: { type: "boolean", description: "loopback TCP with a bearer secret instead of sockets" },
    dir: { type: "string", description: "(serve, internal) the vault directory" },
    "run-dir": { type: "string", description: "(serve, internal) where the sockets go" },
  },
  async run(inv): Promise<Outcome> {
    const { ctx, paths } = inv;
    switch (inv.sub) {
      case "start": {
        argc(inv, 0, 0, "no arguments");
        const cfg = readConfig(paths);
        const already = await daemonStatus(paths);
        if (already.running && already.state) {
          return {
            data: { running: true, started: false, pid: already.state.pid },
            text: `vaultd is already running (pid ${already.state.pid})`,
          };
        }
        const passphrase = await passphraseFor(inv, {
          confirm: false,
          prompt: "Vault passphrase: ",
        });
        const workspace = str(inv, "workspace") ?? cfg.workspace;
        const state = await startDaemon(ctx, paths, cfg, passphrase, {
          tcp: flag(inv, "tcp"),
          workspace: workspace ? resolve(ctx.cwd, workspace) : undefined,
        });
        return {
          data: {
            running: true,
            started: true,
            pid: state.pid,
            runtime: describeEndpoint(state.runtime),
            console: describeEndpoint(state.console),
            workspace: workspace ?? null,
          },
          text: [
            `vaultd started (pid ${state.pid})`,
            `  runtime endpoint ${describeEndpoint(state.runtime)} (for agents)`,
            `  console endpoint ${describeEndpoint(state.console)} (for you)`,
            `  file tools may touch: ${workspace ?? "nothing (no workspace set)"}`,
            'Next: hades demo, or hades goal "..."',
          ].join("\n"),
        };
      }
      case "stop": {
        argc(inv, 0, 0, "no arguments");
        const r = await stopDaemon(paths);
        return {
          data: { stopped: r === "stopped" },
          text: r === "stopped" ? "vaultd stopped" : "vaultd was not running",
        };
      }
      case "status": {
        argc(inv, 0, 0, "no arguments");
        readConfig(paths);
        const st = await daemonStatus(paths);
        const data = {
          running: st.running,
          stale: st.stale,
          pid: st.state?.pid ?? null,
          startedAt: st.state?.startedAt ?? null,
          runtime: st.state ? describeEndpoint(st.state.runtime) : null,
          console: st.state ? describeEndpoint(st.state.console) : null,
        };
        const text = st.running
          ? `vaultd is running (pid ${data.pid}, since ${data.startedAt})\n  runtime ${data.runtime}\n  console ${data.console}`
          : st.stale
            ? "vaultd is not running (a stale state file was found; `hades vault start` replaces it)"
            : "vaultd is not running";
        return { data, text, exit: st.running ? ExitCode.ok : ExitCode.unavailable };
      }
      default: {
        // serve: internal. Reads the passphrase from stdin and runs until told to stop.
        argc(inv, 0, 0, "no arguments");
        const dir = str(inv, "dir");
        const runDir = str(inv, "run-dir");
        if (!dir || !runDir)
          throw new CliError(ExitCode.usage, "vault serve needs --dir and --run-dir");
        await serveDaemon(ctx, {
          dir,
          runDir,
          tcp: flag(inv, "tcp"),
          workspace: str(inv, "workspace"),
        });
        return { data: { stopped: true }, text: "vaultd stopped" };
      }
    }
  },
};

export const consoleCommand: CommandSpec = {
  name: "console",
  summary: "serve the approval console on loopback and print a one-time launch link",
  usage: ["console [--port <n>]"],
  options: { port: { type: "string", description: "port to listen on (default: any free one)" } },
  async run(inv): Promise<Outcome> {
    argc(inv, 0, 0, "no arguments");
    const { ctx, paths } = inv;
    const cfg = readConfig(paths);
    const portText = str(inv, "port");
    const port = portText === undefined ? 0 : Number(portText);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new CliError(ExitCode.usage, "--port must be a number from 0 to 65535");
    }
    const c = await connect(paths, { console: true });
    const backend = c.console;
    if (!backend) throw new CliError(ExitCode.failure, "no console endpoint");
    const company = openCompany(ctx, paths, {
      approvals: c.runtime.ports.approvals,
      audit: c.runtime.ports.audit,
    });
    const listening = await listenConsole(
      {
        backend,
        approvers: [cfg.approver],
        clock: { now: ctx.now },
        redact: scrub,
        // Whoever decides a card here, the company hears about it at once.
        afterDecision: async (card) => {
          const applied = await reconcile(company, backend, ctx.now());
          const mine = applied.find((a) => a.cardId === card.id);
          if (mine) return describeApplied(mine);
          return card.kind === "reserved-action"
            ? "The run waiting on this card continues on its own."
            : undefined;
        },
        budgets: async () => budgetView(company.store, ctx.now()),
      },
      { port },
    );
    const url = listening.launchUrl();
    ctx.io.out(
      inv.json
        ? `${JSON.stringify({ event: "listening", origin: listening.origin, launch: url })}\n`
        : `Approval console: ${url}\nThe link works once. Press Ctrl-C to stop the console.\n`,
    );
    await ctx.stop();
    await listening.close();
    company.close();
    c.close();
    return { data: { stopped: true }, text: "console stopped" };
  },
};
