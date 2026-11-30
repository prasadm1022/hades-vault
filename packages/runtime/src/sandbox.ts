/**
 * Execution sandbox policy. Command execution runs inside a container when one is available;
 * otherwise every exec asks first. There is no third, silent mode.
 *
 * - `SandboxAdapter` is the container seam (`DockerSandbox` is the shipped adapter).
 * - `SandboxPolicy.resolve()` says which mode applies right now (availability is re-probed on a
 *   timer, so a daemon that comes up or goes down is noticed).
 * - Network: an adapter's `network` is `"none"` or `"egress-proxy"`. There is no unproxied value,
 *   so a sidecar can only reach the world through the vault's egress broker.
 */
import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import { nodeCommandRunner, type CommandRunner } from "./tools/command";

export interface ExecRequest {
  argv: string[];
  cwd: string;
  roots: readonly string[];
  timeoutMs: number;
  maxOutputBytes: number;
  env: Record<string, string>;
  signal?: AbortSignal;
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

export interface SandboxAdapter {
  readonly kind: string;
  /** What network the sandboxed process can reach. */
  readonly network: "none" | "egress-proxy";
  available(): Promise<boolean>;
  run(req: ExecRequest): Promise<ExecResult>;
}

export type SandboxMode =
  { mode: "sandboxed"; adapter: SandboxAdapter } | { mode: "ask-first"; reason: string };

export class SandboxPolicy {
  private cached: { at: number; mode: SandboxMode } | undefined;

  constructor(
    private readonly adapter?: SandboxAdapter,
    private readonly o: { recheckMs?: number; now?: () => number } = {},
  ) {}

  async resolve(): Promise<SandboxMode> {
    const now = (this.o.now ?? Date.now)();
    if (this.cached && now - this.cached.at < (this.o.recheckMs ?? 30_000)) return this.cached.mode;
    let mode: SandboxMode;
    if (!this.adapter) mode = { mode: "ask-first", reason: "no sandbox is configured" };
    else {
      let ok: boolean;
      try {
        ok = await this.adapter.available();
      } catch {
        ok = false;
      }
      mode = ok
        ? { mode: "sandboxed", adapter: this.adapter }
        : { mode: "ask-first", reason: `${this.adapter.kind} sandbox is not available` };
    }
    this.cached = { at: now, mode };
    return mode;
  }
}

export interface DockerSandboxOptions {
  /** Image to run. Pin by digest in production. */
  image: string;
  /** Default "none". For network, name a docker network that can reach only the egress proxy. */
  network?: "none" | { egressProxy: string; dockerNetwork: string };
  dockerBinary?: string;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  /** Unprivileged user inside the container, "uid:gid". */
  user?: string;
  run?: CommandRunner;
}

/** Docker network names that are not an isolated network: using one would skip the proxy. */
const OPEN_NETWORKS = new Set(["host", "bridge", "default", "slirp4netns", "pasta", "private"]);

/**
 * A sandbox with network may reach the world only through the egress proxy. The operator names a
 * docker network that can reach nothing else; refuse values that obviously are not one.
 */
function checkNetwork(net: NonNullable<DockerSandboxOptions["network"]>): void {
  if (net === "none") return;
  if (
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(net.dockerNetwork) ||
    OPEN_NETWORKS.has(net.dockerNetwork.toLowerCase())
  )
    throw new Error(
      "dockerNetwork must name an isolated network that reaches only the egress proxy",
    );
  let proxy: URL;
  try {
    proxy = new URL(net.egressProxy);
  } catch {
    throw new Error("egressProxy must be an http(s) URL");
  }
  if (!/^https?:$/.test(proxy.protocol) || proxy.username || proxy.password)
    throw new Error("egressProxy must be an http(s) URL without credentials");
}

const safeMount = (p: string): string => {
  if (!isAbsolute(p) || /[:,\0\n]/.test(p))
    throw new Error("root cannot be mounted into a container");
  return p;
};

/** The docker argv for one exec. Pure, so it is tested without docker. */
export function buildDockerArgs(o: DockerSandboxOptions, req: ExecRequest, name: string): string[] {
  const net = o.network ?? "none";
  checkNetwork(net);
  const args = [
    "run",
    "--rm",
    "--name",
    name,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(o.pidsLimit ?? 256),
    "--memory",
    o.memory ?? "1g",
    "--cpus",
    o.cpus ?? "2",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,size=256m",
    "--network",
    net === "none" ? "none" : net.dockerNetwork,
  ];
  if (o.user) args.push("--user", o.user);
  for (const r of req.roots) args.push("-v", `${safeMount(r)}:${r}:rw`);
  args.push("-w", safeMount(req.cwd));
  const env = { ...req.env };
  if (net !== "none")
    for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"])
      env[k] = net.egressProxy;
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error("invalid environment variable name");
    args.push("-e", `${k}=${v}`);
  }
  args.push(o.image, ...req.argv);
  return args;
}

export class DockerSandbox implements SandboxAdapter {
  readonly kind = "docker";
  readonly network: "none" | "egress-proxy";
  private readonly cmd: CommandRunner;

  constructor(private readonly o: DockerSandboxOptions) {
    if (o.network) checkNetwork(o.network);
    this.network = !o.network || o.network === "none" ? "none" : "egress-proxy";
    this.cmd = o.run ?? nodeCommandRunner;
  }

  async available(): Promise<boolean> {
    try {
      const r = await this.cmd(
        this.o.dockerBinary ?? "docker",
        ["version", "--format", "{{.Server.Version}}"],
        {
          cwd: "/",
          env: { PATH: process.env.PATH ?? "" },
          timeoutMs: 5_000,
          maxBuffer: 64 * 1024,
        },
      );
      return r.code === 0 && r.stdout.trim() !== "";
    } catch {
      return false;
    }
  }

  async run(req: ExecRequest): Promise<ExecResult> {
    const docker = this.o.dockerBinary ?? "docker";
    const name = `hades-exec-${randomBytes(6).toString("hex")}`;
    const args = buildDockerArgs(this.o, req, name);
    const r = await this.cmd(docker, args, {
      cwd: "/",
      env: { PATH: process.env.PATH ?? "" },
      timeoutMs: req.timeoutMs,
      maxBuffer: req.maxOutputBytes,
      ...(req.signal ? { signal: req.signal } : {}),
    });
    if (r.timedOut || r.truncated)
      // Killing the docker CLI does not stop the container; remove it by name.
      await this.cmd(docker, ["rm", "-f", name], {
        cwd: "/",
        env: { PATH: process.env.PATH ?? "" },
        timeoutMs: 10_000,
        maxBuffer: 64 * 1024,
      }).catch(() => undefined);
    return {
      exitCode: r.code,
      stdout: r.stdout,
      stderr: r.stderr,
      timedOut: r.timedOut,
      truncated: r.truncated,
    };
  }
}
