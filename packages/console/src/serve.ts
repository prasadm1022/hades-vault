/**
 * Mounts the console handler on a loopback HTTP server. Loopback only: the console is for the
 * person at this machine, and `Host` is checked against the bound address and port.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createConsoleHandler, type ConsoleHandle } from "./handler";
import type { ConsoleDeps } from "./types";

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export interface ListeningConsole {
  handle: ConsoleHandle;
  port: number;
  /** `http://127.0.0.1:<port>` */
  origin: string;
  /** A fresh single-use link that opens a session. Print it, never log it. */
  launchUrl(): string;
  close(): Promise<void>;
}

export async function listenConsole(
  deps: Omit<ConsoleDeps, "allowedHosts">,
  opts: { host?: string; port?: number } = {},
): Promise<ListeningConsole> {
  const host = opts.host ?? "127.0.0.1";
  if (!LOOPBACK.has(host)) throw new Error("the console only listens on a loopback address");
  let hosts: string[] = [];
  const handle = createConsoleHandler({ ...deps, allowedHosts: () => hosts });
  const server: Server = createServer({ maxHeaderSize: 16 * 1024 }, handle.handler);
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port: opts.port ?? 0 }, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  hosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  const origin = `http://127.0.0.1:${port}`;
  return {
    handle,
    port,
    origin,
    launchUrl: () => `${origin}/launch?key=${handle.newLaunchKey()}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
