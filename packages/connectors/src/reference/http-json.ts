/**
 * The reference connector: a small HTTP JSON API (`items`, with cursor paging and idempotent
 * writes) built on the SDK. It shows the shape every connector takes and is what the conformance
 * suite is first proved against. It is not tied to one vendor: point `baseUrl` at any service that
 * speaks the same four routes (the mock sandbox's `installItemsApi` is one).
 */
import { z } from "zod";
import type { EgressPort, Taint } from "@hades/schemas";
import { BaseConnector } from "../connector";
import type { ConnectorDeps } from "../deps";
import { ConnectorError } from "../errors";
import { EgressHttp, HttpAuth, type HttpResult } from "../http";
import type { RateLimit } from "../rate-limit";
import { RetryPolicy } from "../retry";
import {
  ListInput,
  listOutput,
  type CallContext,
  type ConnectorManifest,
  type OperationDef,
} from "../types";

export const Item = z.object({
  id: z.string().min(1).max(128),
  name: z.string().max(200),
  note: z.string().max(2000).optional(),
  createdAt: z.string().max(40),
});
export type Item = z.infer<typeof Item>;

const IdInput = z.object({ id: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/) });

const operations: Record<string, OperationDef> = {
  "items.list": {
    kind: "read",
    actionClass: "read",
    description: "List items, one page at a time. Pass the returned `next` as `cursor` for more.",
    input: ListInput,
    output: listOutput(Item),
  },
  "items.get": {
    kind: "read",
    actionClass: "read",
    description: "Fetch one item by id.",
    input: IdInput,
    output: Item,
  },
  "items.create": {
    kind: "write",
    actionClass: "write-external",
    description: "Create an item. Needs an idempotency key; repeating the key never creates two.",
    input: z.object({ name: z.string().min(1).max(200), note: z.string().max(2000).optional() }),
    output: Item,
  },
  "items.delete": {
    kind: "write",
    actionClass: "write-external",
    description: "Delete an item by id. Needs an idempotency key.",
    input: IdInput,
    output: z.object({ deleted: z.literal(true) }),
  },
};

export const HttpJsonConfig = z.object({
  /** `https://api.example.com`. */
  baseUrl: z.url(),
  auth: HttpAuth,
  retry: RetryPolicy.optional(),
  rateLimit: z
    .object({ requests: z.int().min(1).max(10_000), perMs: z.int().min(1).max(3_600_000) })
    .optional(),
});
export type HttpJsonConfig = z.input<typeof HttpJsonConfig>;

export class HttpJsonConnector extends BaseConnector {
  private readonly http: EgressHttp;

  constructor(config: HttpJsonConfig, egress: EgressPort, deps?: ConnectorDeps) {
    // Config comes from outside. A bad one is reported by field, never by echoing its value.
    const parsed = HttpJsonConfig.safeParse(config);
    if (!parsed.success)
      throw new ConnectorError(
        "invalid-config",
        {},
        [...new Set(parsed.error.issues.map((i) => i.path.join(".")))].join(", "),
      );
    const c = parsed.data;
    const rateLimit: RateLimit = c.rateLimit ?? { requests: 10, perMs: 1000 };
    const retry = RetryPolicy.parse(c.retry ?? {});
    const manifest: ConnectorManifest = {
      id: "http-json",
      version: "0.1.0",
      description: "Reference connector for an HTTP JSON items API.",
      hosts: [new URL(c.baseUrl).hostname.toLowerCase()],
      idempotencyHeader: "Idempotency-Key",
      rateLimit,
      retry,
      operations,
    };
    super(manifest);
    this.http = new EgressHttp({
      egress,
      baseUrl: c.baseUrl,
      hosts: manifest.hosts,
      auth: c.auth,
      retry,
      rateLimit,
      idempotencyHeader: manifest.idempotencyHeader,
      ...(deps ? { deps } : {}),
    });
  }

  protected async perform(
    op: string,
    input: unknown,
    ctx: CallContext,
  ): Promise<{ data: unknown; taint?: Taint }> {
    const call = ctx.signal ? { token: ctx.token, signal: ctx.signal } : { token: ctx.token };
    const key = ctx.idempotencyKey;
    let r: HttpResult;
    switch (op) {
      case "items.list": {
        const i = input as z.infer<typeof ListInput>;
        r = await this.http.request(
          { method: "GET", path: "/v1/items", query: { limit: i.limit, cursor: i.cursor } },
          call,
        );
        break;
      }
      case "items.get":
        r = await this.http.request(
          { method: "GET", path: `/v1/items/${encodeURIComponent((input as { id: string }).id)}` },
          call,
        );
        break;
      case "items.create":
        r = await this.http.request(
          {
            method: "POST",
            path: "/v1/items",
            body: input,
            ...(key ? { idempotencyKey: key } : {}),
          },
          call,
        );
        break;
      case "items.delete":
        r = await this.http.request(
          {
            method: "DELETE",
            path: `/v1/items/${encodeURIComponent((input as { id: string }).id)}`,
            ...(key ? { idempotencyKey: key } : {}),
          },
          call,
        );
        break;
      default:
        throw new ConnectorError("unknown-operation");
    }
    return { data: r.json, taint: r.taint };
  }
}
