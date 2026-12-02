/**
 * What `hades vault start` records about the daemon it started: the pid and the two endpoints.
 * The file can hold the loopback bearer secrets (TCP mode), so it is 0600 in a 0700 directory,
 * and `vault status` never prints an endpoint's secret.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import net from "node:net";
import { z } from "zod";

export const EndpointSchema = z.union([
  // `issuerSecret` (runtime endpoint only) lets the holder issue tokens; the file is 0600.
  z.strictObject({
    kind: z.literal("unix"),
    path: z.string().min(1),
    issuerSecret: z.string().min(32).optional(),
  }),
  z.strictObject({
    kind: z.literal("tcp"),
    host: z.string().min(1),
    port: z.int().min(1).max(65535),
    secret: z.string().min(16),
    issuerSecret: z.string().min(32).optional(),
  }),
]);
export type EndpointJson = z.infer<typeof EndpointSchema>;

export const DaemonState = z.strictObject({
  version: z.literal(1),
  pid: z.int().positive(),
  startedAt: z.string(),
  vaultDir: z.string(),
  runtime: EndpointSchema,
  console: EndpointSchema,
});
export type DaemonState = z.infer<typeof DaemonState>;

/** What `vaultd` prints on its first stdout line once both listeners are up. */
export const ReadyLine = z.object({
  event: z.literal("ready"),
  version: z.literal("v1"),
  runtime: EndpointSchema,
  console: EndpointSchema,
});
export type ReadyLine = z.infer<typeof ReadyLine>;

export function readDaemonState(file: string): DaemonState | undefined {
  if (!existsSync(file)) return undefined;
  try {
    return DaemonState.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
}

export function writeDaemonState(file: string, state: DaemonState): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(DaemonState.parse(state))}\n`, { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
}

export const removeDaemonState = (file: string): void => rmSync(file, { force: true });

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists but is not ours to signal.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Can a connection be made to this endpoint right now? */
export function endpointReachable(ep: EndpointJson, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const sock =
      ep.kind === "unix" ? net.connect({ path: ep.path }) : net.connect(ep.port, ep.host);
    const done = (ok: boolean): void => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

/** A copy that is safe to print: no bearer secrets. */
export const describeEndpoint = (ep: EndpointJson): string =>
  ep.kind === "unix" ? `unix:${ep.path}` : `tcp:${ep.host}:${ep.port}`;
