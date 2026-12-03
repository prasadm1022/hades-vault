/**
 * Three ways to reach the same vaultd core: in process, over a Unix domain socket, and over
 * loopback TCP with a bearer secret. The contract suite runs unchanged against each.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConsoleClient,
  createConsoleApi,
  createRuntimeApi,
  VaultClient,
  VaultdServer,
  type ConsoleApi,
  type Endpoint,
  type ServerLimits,
  type VaultPorts,
} from "../src/index";
import { makeEnv, OPEN_CEILING, type Env } from "./helpers";

export type HarnessKind = "in-process" | "unix" | "tcp";

export interface Harness {
  kind: HarnessKind;
  env: Env;
  /** What the agent runtime gets. */
  ports: VaultPorts;
  /** What the vault console gets. */
  console: ConsoleApi;
  server?: VaultdServer;
  endpoints?: { runtime: Endpoint; console?: Endpoint };
  dir?: string;
  close(): Promise<void>;
}

export async function makeHarness(
  kind: HarnessKind,
  opts: { limits?: ServerLimits; env?: Env } = {},
): Promise<Harness> {
  const env = opts.env ?? makeEnv({ approvals: { defaultTtlMs: 60_000 } });
  env.core.catalog.register({ name: "pay.send", actionClass: "money" });
  const runtime = createRuntimeApi({
    unsafeAllowUnrootedCeiling: true,
    core: env.core,
    audit: env.audit,
    tokenCeiling: OPEN_CEILING,
  });
  const console_ = createConsoleApi(env.core);
  if (kind === "in-process") {
    return { kind, env, ports: runtime, console: console_, close: async () => {} };
  }
  // mkdtemp makes the directory 0700, which the server insists on for a socket.
  const dir = mkdtempSync(join(tmpdir(), "hv-vaultd-"));
  const server = new VaultdServer({
    runtime,
    console: console_,
    ...(opts.limits ? { limits: opts.limits } : {}),
    redact: (s) => s.replaceAll("hunter2", "[redacted]"),
  });
  const endpoints = await server.listen(
    kind === "unix"
      ? {
          runtime: { kind: "unix", path: join(dir, "runtime.sock") },
          console: { kind: "unix", path: join(dir, "console.sock") },
        }
      : { runtime: { kind: "tcp" }, console: { kind: "tcp" } },
  );
  const client = new VaultClient(endpoints.runtime);
  const consoleClient = new ConsoleClient(endpoints.console as Endpoint);
  return {
    kind,
    env,
    ports: client.ports,
    console: consoleClient,
    server,
    endpoints,
    dir,
    close: async () => {
      client.close();
      consoleClient.close();
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
