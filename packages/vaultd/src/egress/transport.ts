/**
 * Network seams for the egress broker, both injectable so tests never touch the network:
 *
 * - `DnsResolver`: the broker resolves names itself, validates every answer, then connects to the
 *   validated IP. The transport is never asked to resolve anything.
 * - `HttpTransport`: sends one request to one already-validated IP. The default implementation
 *   uses node:http / node:https, sends the original name as `Host` and as TLS SNI (and verifies
 *   the certificate against that name), and never reuses connections across requests.
 */
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { EgressError } from "../errors";

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface DnsResolver {
  resolve(hostname: string): Promise<ResolvedAddress[]>;
}

export class SystemDnsResolver implements DnsResolver {
  async resolve(hostname: string): Promise<ResolvedAddress[]> {
    const all = await dns.promises.lookup(hostname, { all: true, verbatim: true });
    return all.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
  }
}

export interface TransportRequest {
  method: string;
  /** The original URL: used for the path, the Host header and TLS SNI, never for connecting. */
  url: URL;
  /** The validated address to connect to. */
  address: string;
  family: 4 | 6;
  /** Final header set, lowercase names, including `host`. */
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxBytes: number;
}

export interface TransportResponse {
  status: number;
  /** Lowercase names; repeated headers joined with ", ". */
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface HttpTransport {
  request(req: TransportRequest): Promise<TransportResponse>;
}

const MAX_HEADER_COUNT = 100;

export class NodeHttpTransport implements HttpTransport {
  request(req: TransportRequest): Promise<TransportResponse> {
    return new Promise<TransportResponse>((resolve, reject) => {
      const isHttps = req.url.protocol === "https:";
      const bare = req.url.hostname.replace(/^\[|\]$/g, "");
      const options: https.RequestOptions = {
        host: req.address,
        family: req.family,
        port: Number(req.url.port) || (isHttps ? 443 : 80),
        method: req.method,
        path: `${req.url.pathname}${req.url.search}`,
        headers: req.headers,
        setHost: false,
        // A fresh agent per request: no connection is ever shared between origins.
        agent: false,
      };
      if (isHttps) {
        if (!isIP(bare)) options.servername = bare;
        options.minVersion = "TLSv1.2";
        options.rejectUnauthorized = true;
      }
      let settled = false;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const r = (isHttps ? https : http).request(options, (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (c: Buffer) => {
          total += c.length;
          if (total > req.maxBytes) {
            finish(() => reject(new EgressError("response too large")));
            r.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => {
          const headers: Record<string, string> = {};
          let n = 0;
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined || n++ >= MAX_HEADER_COUNT) continue;
            headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
          }
          finish(() =>
            resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks) }),
          );
        });
        res.on("error", () => finish(() => reject(new EgressError("connection error"))));
      });
      const timer = setTimeout(() => {
        finish(() => reject(new EgressError("request timed out")));
        r.destroy();
      }, req.timeoutMs);
      r.on("error", (e: NodeJS.ErrnoException) => {
        const code =
          typeof e.code === "string" && /^[A-Z0-9_]{1,40}$/.test(e.code) ? ` (${e.code})` : "";
        finish(() => reject(new EgressError(`connection failed${code}`)));
      });
      if (req.body !== undefined) r.write(req.body);
      r.end();
    });
  }
}
