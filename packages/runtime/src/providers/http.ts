import type { EgressPort, EgressRequest, SecretHandle } from "@hades/schemas";
import { AbortError, ProviderError, clip, kindForStatus } from "../errors";
import { type RetryOptions, header, parseRetryAfter, withRetry } from "../provider";

export interface HttpProviderOptions {
  egress: EgressPort;
  /** Defaults to hv-secret://llm/<provider id>. vaultd resolves it; the runtime never sees the value. */
  secretHandle?: SecretHandle;
  baseUrl?: string;
  timeoutMs?: number;
  retry?: RetryOptions;
  /** Extra non-secret headers. */
  headers?: Record<string, string>;
}

/**
 * POST a JSON body through the egress port with retries. The API key is attached by vaultd from
 * the handle; nothing here can read it. Error messages carry only the API's own error type and a
 * clipped message, never our request body.
 */
export async function postJson(opts: {
  providerId: string;
  egress: EgressPort;
  url: string;
  body: unknown;
  headers: Record<string, string>;
  /** Omitted only for local endpoints that need no credential. */
  auth?: NonNullable<EgressRequest["auth"]>;
  token: string;
  timeoutMs?: number;
  retry?: RetryOptions;
  signal?: AbortSignal;
}): Promise<unknown> {
  const { providerId } = opts;
  return withRetry(
    async () => {
      if (opts.signal?.aborted) throw new AbortError();
      let res;
      try {
        res = await opts.egress.fetch(
          {
            method: "POST",
            url: opts.url,
            headers: { "content-type": "application/json", ...opts.headers },
            body: JSON.stringify(opts.body),
            ...(opts.auth ? { auth: opts.auth } : {}),
            timeoutMs: opts.timeoutMs ?? 120_000,
          },
          opts.token,
        );
      } catch (e) {
        if (opts.signal?.aborted) throw new AbortError();
        if (e instanceof ProviderError) throw e;
        throw new ProviderError({
          kind: "network",
          providerId,
          message: clip(e instanceof Error ? e.message : String(e)),
        });
      }
      if (res.status < 200 || res.status >= 300) {
        const retryAfterMs = parseRetryAfter(header(res.headers, "retry-after"));
        throw new ProviderError({
          kind: kindForStatus(res.status),
          providerId,
          status: res.status,
          message: describeErrorBody(res.body),
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        });
      }
      try {
        return JSON.parse(res.body) as unknown;
      } catch {
        throw new ProviderError({
          kind: "bad_response",
          providerId,
          status: res.status,
          message: "response is not JSON",
        });
      }
    },
    { ...opts.retry, ...(opts.signal ? { signal: opts.signal } : {}) },
  );
}

/** Extract `error.type` / `error.message` from an API error body, clipped. */
function describeErrorBody(body: string): string {
  try {
    const j = JSON.parse(body) as {
      error?: { type?: unknown; message?: unknown; code?: unknown } | string;
    };
    if (typeof j.error === "string") return clip(j.error);
    const type =
      typeof j.error?.type === "string"
        ? j.error.type
        : typeof j.error?.code === "string"
          ? j.error.code
          : "error";
    const msg = typeof j.error?.message === "string" ? j.error.message : "";
    return clip(`${type}${msg ? `: ${msg}` : ""}`);
  } catch {
    return "non-JSON error body";
  }
}

export function badResponse(providerId: string, e: unknown): ProviderError {
  return new ProviderError({
    kind: "bad_response",
    providerId,
    message: clip(e instanceof Error ? e.message : String(e)),
  });
}
