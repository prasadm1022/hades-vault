/** `hades trace`: serve the company's real timeline to the animated dashboard. */
import { resolve } from "node:path";
import type { ApprovalPort, AuditPort } from "@hades/schemas";
import {
  Projection,
  TraceRecorder,
  consoleDeptId,
  createTraceApp,
  listenTrace,
  openTraceBus,
  tablesFromStore,
} from "@hades/trace";
import { argc, flag, str, type CommandSpec, type Outcome } from "../command";
import { openCompany, reconcile } from "../company";
import { readConfig } from "../config";
import { CliError, ExitCode } from "../exit";
import { connect, daemonStatus } from "../vaultctl";

const offline = (): Promise<never> => Promise.reject(new Error("vaultd is not running"));
const OFFLINE_APPROVALS: ApprovalPort = {
  request: offline,
  get: offline,
  list: offline,
  wait: offline,
  redeem: offline,
};
const OFFLINE_AUDIT: AuditPort = { append: offline };

const portOf = (raw: string | undefined): number => {
  const port = raw === undefined ? 8787 : Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new CliError(ExitCode.usage, "--port must be a number from 0 to 65535");
  }
  return port;
};

export const traceCommand: CommandSpec = {
  name: "trace",
  summary: "serve the live company timeline the animated dashboard watches, on loopback",
  usage: [
    "trace [--port <n>] [--record <file>] [--token <secret>] [--passphrase-stdin]",
    "trace --record trace.jsonl   (also writes trace.events.jsonl, one event per line)",
  ],
  options: {
    port: { type: "string", description: "loopback port (8787)" },
    record: {
      type: "string",
      description: "write a replayable recording; the console reads it with VITE_HADES_SOURCE=log",
    },
    token: {
      type: "string",
      description: "require this bearer token from the dashboard (VITE_VAULT_TOKEN)",
    },
    "passphrase-stdin": {
      type: "boolean",
      description: "read the vault passphrase from stdin, so approvals work from the dashboard",
    },
  },
  async run(inv): Promise<Outcome> {
    argc(inv, 0, 0, "no arguments");
    const { ctx, paths } = inv;
    const cfg = readConfig(paths);
    const port = portOf(str(inv, "port"));
    const recordTo = str(inv, "record");
    const token = str(inv, "token");

    // The timeline is readable without vaultd (the org store is a local file), but halting and
    // deciding need it. A missing daemon is a watch-only server, not a failure to start.
    const status = await daemonStatus(paths);
    const vault = status.running ? await connect(paths, { console: true }) : undefined;
    const consoleApi = vault?.console;
    const company = openCompany(ctx, paths, {
      approvals: vault?.runtime.ports.approvals ?? OFFLINE_APPROVALS,
      audit: vault?.runtime.ports.audit ?? OFFLINE_AUDIT,
    });
    const bus = openTraceBus(paths.traceDb);

    // Approving from the dashboard is a presence check: the passphrase stays in this process and is
    // never sent to the browser. Absent means the operator can watch, nudge and comfort, not approve.
    let passphrase: string | undefined;
    if (vault && (flag(inv, "passphrase-stdin") || ctx.io.interactive)) {
      const line = flag(inv, "passphrase-stdin")
        ? await ctx.io.readStdinLine()
        : await ctx.io.readSecret("Vault passphrase (blank watches only): ");
      passphrase = line && line.length > 0 ? line : undefined;
    }

    const tables = () => tablesFromStore(company.store);

    const app = createTraceApp({
      bus,
      tables,
      now: ctx.now,
      approver: cfg.approver,
      ...(consoleApi
        ? {
            approvals: consoleApi,
            decide: (cardId, input) => consoleApi.decide(cardId, input),
            killAll: (reason) => consoleApi.killAll(reason),
            reconcile: async () => {
              // The card is decided; org applies it here so the company actually changes.
              await reconcile(company, consoleApi, ctx.now());
            },
          }
        : {}),
      ...(passphrase ? { passphrase: () => passphrase } : {}),
      deptOfSeat: (seatId) => {
        const employee = company.store.employees.get(seatId);
        return employee ? consoleDeptId(employee.department) : undefined;
      },
      ...(token ? { token } : {}),
    });

    const recorder = recordTo
      ? new TraceRecorder({
          bus,
          to: resolve(ctx.cwd, recordTo),
          boot: () => new Projection(tables()).boot(0, ctx.now()),
          now: ctx.now,
        })
      : undefined;

    const listening = await listenTrace(app, { port });
    recorder?.start();

    const seats = new Set(new Projection(tables()).seats().map((s) => s.id)).size;
    const lines = [
      `Dashboard timeline: ${listening.origin}`,
      `  snapshot ${listening.origin}/v1/trace/snapshot`,
      `  stream   ${listening.origin}/v1/trace/stream   (SSE, Last-Event-ID aware)`,
      `  events   ${listening.origin}/v1/trace/events   (polling fallback)`,
      `  operator POST ${listening.origin}/v1/operator/{halt|nudge|comfort|approval}`,
      `  vaultd ${vault ? "connected" : "not running: watch-only until `hades vault start`"}`,
      token
        ? "  token auth is on: set VITE_VAULT_TOKEN to the same secret"
        : "  token auth is off (loopback only)",
      recorder ? `  recording ${recorder.paths.log}` : "",
      recorder ? `  raw events ${recorder.paths.events}` : "",
      `The company has ${seats} seat(s) on the floor.`,
      "In the dashboard: VITE_HADES_SOURCE=vault, then open http://localhost:5210",
      "Press Ctrl-C to stop the timeline.",
    ].filter(Boolean);
    ctx.io.out(
      inv.json
        ? `${JSON.stringify({
            event: "listening",
            origin: listening.origin,
            vaultd: Boolean(vault),
            seats,
            ...(recorder ? { recording: recorder.paths } : {}),
          })}\n`
        : `${lines.join("\n")}\n`,
    );

    await ctx.stop();
    recorder?.stop();
    await listening.close();
    bus.close();
    company.close();
    vault?.close();
    return {
      data: {
        stopped: true,
        ...(recorder ? { recording: recorder.paths } : {}),
      },
      text: "trace stopped",
    };
  },
};
