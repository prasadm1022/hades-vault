/**
 * A small REST API for the mock sandbox: `items` with cursor paging and idempotent writes, the
 * way payment and ticketing APIs behave. The reference connector talks to it.
 *
 *   GET    /v1/items?limit=&cursor=   -> { items, next? }
 *   GET    /v1/items/:id              -> item
 *   POST   /v1/items {name, note?}    -> 201 item        (Idempotency-Key honoured)
 *   DELETE /v1/items/:id              -> {deleted: true}  (Idempotency-Key honoured)
 */
import { sha256Hex } from "@hades/schemas";
import type { MockSandbox, RouteReply, RouteRequest } from "./sandbox";

export interface StoredItem {
  id: string;
  name: string;
  note?: string;
  createdAt: string;
}

export interface ItemsApi {
  items: Map<string, StoredItem>;
  /** How many times each write actually changed state (replays do not count). */
  effects: { create: number; delete: number };
}

export function installItemsApi(sandbox: MockSandbox, seed: { name: string }[] = []): ItemsApi {
  const api: ItemsApi = { items: new Map(), effects: { create: 0, delete: 0 } };
  const replays = new Map<string, { bodyHash: string; reply: RouteReply }>();
  let n = 0;
  const add = (name: string, note?: string): StoredItem => {
    const item: StoredItem = {
      id: `itm_${String(++n).padStart(4, "0")}`,
      name,
      ...(note !== undefined ? { note } : {}),
      createdAt: new Date(sandbox.o.time.now()).toISOString(),
    };
    api.items.set(item.id, item);
    return item;
  };
  for (const s of seed) add(s.name);

  /** Same key and same request: the stored answer again. Same key, other request: 409. */
  const idempotent = (r: RouteRequest, fingerprint: string, run: () => RouteReply): RouteReply => {
    if (r.key === undefined) return run();
    const bodyHash = sha256Hex(fingerprint);
    const seen = replays.get(r.key);
    if (seen) {
      return seen.bodyHash === bodyHash
        ? {
            ...seen.reply,
            headers: { ...(seen.reply.headers ?? {}), "idempotent-replayed": "true" },
          }
        : { status: 409, json: { error: "idempotency key reused with another request" } };
    }
    const reply = run();
    replays.set(r.key, { bodyHash, reply });
    return reply;
  };

  sandbox.route("GET", "/v1/items", (r) => {
    const limit = Math.min(100, Math.max(1, Number(r.query.limit ?? 10) || 10));
    const start = r.query.cursor ? Number(Buffer.from(r.query.cursor, "base64url").toString()) : 0;
    if (!Number.isInteger(start) || start < 0)
      return { status: 400, json: { error: "bad cursor" } };
    const all = [...api.items.values()];
    const page = all.slice(start, start + limit);
    const next =
      start + limit < all.length
        ? Buffer.from(String(start + limit)).toString("base64url")
        : undefined;
    return { status: 200, json: { items: page, ...(next ? { next } : {}) } };
  });

  sandbox.route("GET", "/v1/items/:id", (r) => {
    const item = api.items.get(r.params.id as string);
    return item ? { status: 200, json: item } : { status: 404, json: { error: "not found" } };
  });

  sandbox.route("POST", "/v1/items", (r) => {
    const body = (r.json ?? {}) as { name?: unknown; note?: unknown };
    if (typeof body.name !== "string" || body.name === "")
      return { status: 422, json: { error: "name is required" } };
    return idempotent(r, JSON.stringify(body), () => {
      api.effects.create++;
      const item = add(body.name as string, typeof body.note === "string" ? body.note : undefined);
      return { status: 201, json: item };
    });
  });

  sandbox.route("DELETE", "/v1/items/:id", (r) =>
    idempotent(r, `delete ${r.params.id}`, () => {
      if (!api.items.delete(r.params.id as string))
        return { status: 404, json: { error: "not found" } };
      api.effects.delete++;
      return { status: 200, json: { deleted: true } };
    }),
  );

  return api;
}
