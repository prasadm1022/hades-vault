/**
 * Deterministic stand-ins for the world outside the process: a clock, ids, DNS and the network.
 * Nothing here opens a socket or sleeps. The egress transport is where the "internet" is played,
 * so a scenario decides exactly what a remote server answers and can read what it was sent.
 */
import type { ClockPort, IdPort } from "@hades/schemas";
import type {
  DnsResolver,
  HttpTransport,
  ResolvedAddress,
  TransportRequest,
  TransportResponse,
} from "@hades/vaultd";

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

/** Names resolve to fixed public addresses; anything else does not exist. */
export class FakeDns implements DnsResolver {
  constructor(private readonly table: Record<string, string[]>) {}
  async resolve(hostname: string): Promise<ResolvedAddress[]> {
    const a = this.table[hostname];
    if (!a) throw new Error(`NXDOMAIN ${hostname}`);
    return a.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  }
}

export const reply = (
  status: number,
  body = "",
  headers: Record<string, string> = {},
): TransportResponse => ({ status, headers, body: new TextEncoder().encode(body) });

export type Handler = (
  req: TransportRequest,
  n: number,
) => TransportResponse | Error | Promise<TransportResponse | Error>;

/** Records every request that reaches the last hop, and answers from a programmable handler. */
export class ScriptedTransport implements HttpTransport {
  readonly requests: TransportRequest[] = [];
  handler: Handler = () => reply(200, "ok");
  async request(req: TransportRequest): Promise<TransportResponse> {
    this.requests.push(req);
    const r = await this.handler(req, this.requests.length);
    if (r instanceof Error) throw r;
    return r;
  }
}

/** What a remote host could read of one request: everything on the wire. */
export const wireText = (r: TransportRequest): string =>
  JSON.stringify({ url: r.url.href, headers: r.headers, body: r.body ?? "" });
