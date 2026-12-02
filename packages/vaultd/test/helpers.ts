/** Shared fakes for the vaultd tests: clock, ids, audit, DNS, transport, secrets, wiring. */
import {
  canonicalJson,
  GENESIS_HASH,
  RESERVED_CLASSES,
  sha256Hex,
  type AuditEntry,
  type AuditPort,
  type CapabilityClaims,
  type ClockPort,
  type Grant,
  type IdPort,
  type Taint,
} from "@hades/schemas";
import {
  createVaultdCore,
  hostAllowed,
  MemoryStore,
  type DnsResolver,
  type HttpTransport,
  type ResolvedAddress,
  type SecretResolver,
  type TransportRequest,
  type TransportResponse,
  type VaultdCoreOptions,
} from "../src/index";

/** A token ceiling that lets every tool and class through: for tests that exercise reserved classes. */
export const OPEN_CEILING = { tools: ["*"], allowReservedClasses: [...RESERVED_CLASSES] };

export class FakeClock implements ClockPort {
  constructor(public t = Date.parse("2026-11-30T12:00:00.000Z")) {}
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

export class SeqIds implements IdPort {
  private n = 0;
  next(prefix: string): string {
    return `${prefix}_${++this.n}`;
  }
}

/** In-memory audit log with a real hash chain so entries have the production shape. */
export class MemoryAudit implements AuditPort {
  entries: AuditEntry[] = [];
  async append(e: {
    actor: string;
    action: string;
    subject?: string;
    data?: Record<string, unknown>;
  }): Promise<AuditEntry> {
    const prev = this.entries[this.entries.length - 1];
    const body = {
      seq: this.entries.length,
      ts: new Date(0).toISOString(),
      actor: e.actor,
      action: e.action,
      ...(e.subject !== undefined ? { subject: e.subject } : {}),
      // Round-trip through JSON so the log holds exactly what a persistent log would.
      data: JSON.parse(JSON.stringify(e.data ?? {})) as Record<string, unknown>,
      prevHash: prev?.hash ?? GENESIS_HASH,
    };
    const entry: AuditEntry = { ...body, hash: sha256Hex(canonicalJson(body)) };
    this.entries.push(entry);
    return entry;
  }
  byAction(action: string): AuditEntry[] {
    return this.entries.filter((e) => e.action === action);
  }
  last(action?: string): AuditEntry | undefined {
    const list = action ? this.byAction(action) : this.entries;
    return list[list.length - 1];
  }
  /** The whole log as one string, for "this value never appears anywhere" assertions. */
  dump(): string {
    return JSON.stringify(this.entries);
  }
}

export class FakeDns implements DnsResolver {
  calls: string[] = [];
  /** Per name: a list of answers; each lookup consumes the next, the last one repeats. */
  constructor(private readonly answers: Record<string, string[][]> = {}) {}
  set(name: string, ...answers: string[][]): void {
    this.answers[name] = answers;
  }
  async resolve(hostname: string): Promise<ResolvedAddress[]> {
    this.calls.push(hostname);
    const seq = this.answers[hostname];
    if (!seq || seq.length === 0) throw new Error(`NXDOMAIN ${hostname}`);
    const n = this.calls.filter((c) => c === hostname).length - 1;
    const answer = seq[Math.min(n, seq.length - 1)] as string[];
    return answer.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  }
}

export type Handler = (req: TransportRequest) => TransportResponse | Promise<TransportResponse>;

export const reply = (
  status: number,
  body = "",
  headers: Record<string, string> = {},
): TransportResponse => ({ status, headers, body: new TextEncoder().encode(body) });

export class FakeTransport implements HttpTransport {
  requests: TransportRequest[] = [];
  constructor(public handler: Handler = () => reply(200, "ok")) {}
  async request(req: TransportRequest): Promise<TransportResponse> {
    this.requests.push(req);
    return this.handler(req);
  }
}

export class FakeSecrets implements SecretResolver {
  resolved: Array<{ handle: string; host: string }> = [];
  constructor(private readonly secrets: Record<string, { value: string; hosts: string[] }>) {}
  async resolve(handle: string, host: string): Promise<string> {
    const s = this.secrets[handle];
    // The errors deliberately contain the value: the broker must never forward them.
    if (!s) throw new Error(`unknown handle ${handle}`);
    if (!hostAllowed(s.hosts, host)) throw new Error(`secret ${s.value} is not bound to ${host}`);
    this.resolved.push({ handle, host });
    return s.value;
  }
  async bindings(handle: string): Promise<string[] | undefined> {
    return this.secrets[handle]?.hosts;
  }
}

// Assembled at run time so no complete token-shaped literal sits in the source.
export const SECRET = ["sk", "live", "4f9a1c7e22b84d6fa0c3"].join("-");
export const HANDLE = "hv-secret://github/token";
export const PASS = "correct horse battery staple";

export interface Env {
  core: ReturnType<typeof createVaultdCore>;
  clock: FakeClock;
  audit: MemoryAudit;
  store: MemoryStore;
  dns: FakeDns;
  transport: FakeTransport;
  secrets: FakeSecrets;
  issue: (grants: Grant[], o?: IssueOpts) => Promise<{ token: string; claims: CapabilityClaims }>;
}

export interface IssueOpts {
  runId?: string;
  employeeId?: string;
  ticketId?: string;
  taint?: Taint;
  ttlSeconds?: number;
  maxToolCalls?: number;
  layers?: Grant[][];
}

export function makeEnv(over: Partial<VaultdCoreOptions> = {}): Env {
  // `egress` is merged, not replaced: a test that tunes one limit must keep the fake transport
  // and DNS, or it would fall back to the real resolver (and the network).
  const { egress: egressOver, ...rest } = over;
  const clock = new FakeClock();
  const audit = new MemoryAudit();
  const store = new MemoryStore();
  const dns = new FakeDns({
    "api.example.com": [["93.184.216.34"]],
    "other.example.org": [["198.51.101.7"]],
  });
  const transport = new FakeTransport();
  const secrets = new FakeSecrets({
    [HANDLE]: { value: SECRET, hosts: ["api.example.com"] },
  });
  const core = createVaultdCore({
    store,
    audit,
    clock,
    ids: new SeqIds(),
    secrets,
    stepUp: {
      verifyPassphrase: async (_who, p) => p === PASS,
    },
    egress: { transport, dns, ...egressOver },
    ...rest,
  });
  const issue: Env["issue"] = (grants, o = {}) =>
    core.tokens.issue({
      runId: o.runId ?? "run_1",
      employeeId: o.employeeId ?? "emp_1",
      ...(o.ticketId !== undefined ? { ticketId: o.ticketId } : {}),
      layers: o.layers ?? [grants],
      taint: o.taint ?? { tainted: false, sources: [] },
      ttlSeconds: o.ttlSeconds ?? 3600,
      ...(o.maxToolCalls !== undefined ? { budget: { maxToolCalls: o.maxToolCalls } } : {}),
    });
  return { core, clock, audit, store, dns, transport, secrets, issue };
}

export const grant = (
  tool: string,
  classes: Grant["classes"],
  constraints: Grant["constraints"] = {},
): Grant => ({ tool, classes, constraints });

export const stepUp = { method: "passphrase", passphrase: PASS } as const;
