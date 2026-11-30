import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLEAN_TAINT } from "@hades/schemas";
import { Db } from "@hades/vault";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateSigningKey, MemoryStore, SqliteStore, type Store } from "../src/index";
import { FakeClock, grant, makeEnv, MemoryAudit, SeqIds, stepUp } from "./helpers";

/**
 * The persistent store (HV-026): the same contract as the in-memory one, plus what a restart
 * must find as it was left.
 */

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hv-vaultd-store-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const stores: Array<[string, () => Store]> = [
  ["MemoryStore", () => new MemoryStore()],
  ["SqliteStore", () => new SqliteStore(Db.open(":memory:"))],
];

describe.each(stores)("%s contract", (_name, make) => {
  it("round-trips JSON, overwrites and deletes", async () => {
    const s = make();
    expect(await s.get("a/1")).toBeUndefined();
    await s.put("a/1", { n: 1, list: [1, 2], nested: { ok: true }, s: "héllo ☃" });
    expect(await s.get("a/1")).toEqual({ n: 1, list: [1, 2], nested: { ok: true }, s: "héllo ☃" });
    await s.put("a/1", "second");
    expect(await s.get("a/1")).toBe("second");
    await s.delete("a/1");
    expect(await s.get("a/1")).toBeUndefined();
    await expect(s.delete("a/1")).resolves.toBeUndefined();
  });

  it("lists by prefix in key order, and treats the prefix literally", async () => {
    const s = make();
    for (const k of [
      "cards/b",
      "cards/a",
      "cards/c",
      "cardsx/z",
      "taint/1",
      "100%/a",
      "100x/b",
      "a_b/1",
      "aXb/1",
    ])
      await s.put(k, k.toUpperCase());
    expect((await s.list("cards/")).map((r) => r.key)).toEqual(["cards/a", "cards/b", "cards/c"]);
    expect((await s.list("100%")).map((r) => r.key)).toEqual(["100%/a"]);
    expect((await s.list("a_b")).map((r) => r.key)).toEqual(["a_b/1"]);
    expect(await s.list("zzz")).toEqual([]);
    expect((await s.list("")).length).toBe(9);
    expect(await s.list<string>("taint/")).toEqual([{ key: "taint/1", value: "TAINT/1" }]);
  });

  it("hands out copies: changing what was read or written never changes the store", async () => {
    const s = make();
    const v = { list: [1] };
    await s.put("k", v);
    v.list.push(2);
    const got = (await s.get<{ list: number[] }>("k"))!;
    got.list.push(3);
    expect(await s.get("k")).toEqual({ list: [1] });
  });

  it("refuses values that are not JSON", async () => {
    const s = make();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const bad of [undefined, () => 1, circular, 10n]) {
      await expect(s.put("k", bad)).rejects.toThrow();
    }
    expect(await s.get("k")).toBeUndefined();
  });
});

describe("SqliteStore", () => {
  it("refuses empty and oversized keys", async () => {
    const s = new SqliteStore(Db.open(":memory:"));
    await expect(s.put("", 1)).rejects.toThrow(/bad key/);
    await expect(s.get("k".repeat(513))).rejects.toThrow(/bad key/);
  });

  it("keeps what it holds across a close and reopen, and migrates once", async () => {
    const file = join(dir, "vault.sqlite");
    const first = Db.open(file);
    const a = new SqliteStore(first, new FakeClock());
    await a.put("kill/state", { epoch: 3, killed: true });
    first.close();
    const second = Db.open(file);
    const b = new SqliteStore(second);
    expect(await b.get("kill/state")).toEqual({ epoch: 3, killed: true });
    expect(
      second.all("SELECT scope, version FROM schema_migrations WHERE scope = 'vaultd'"),
    ).toEqual([{ scope: "vaultd", version: 1 }]);
    second.close();
  });

  it("stores the time of the last write", async () => {
    const db = Db.open(":memory:");
    const clock = new FakeClock();
    const s = new SqliteStore(db, clock);
    await s.put("k", 1);
    clock.advance(5_000);
    await s.put("k", 2);
    expect(db.get<{ updated_at: string }>("SELECT updated_at FROM vaultd_kv")?.updated_at).toBe(
      "2026-11-30T12:00:05.000Z",
    );
  });
});

describe("vaultd state survives a restart", () => {
  // Two cores over the same database file, as before and after a restart. Ids come from one
  // sequence, as random ids would in production, so a new token never reuses a revoked id.
  const ids = new SeqIds();
  const boot = (db: Db, shared: { key: ReturnType<typeof generateSigningKey> | undefined }) => {
    const clock = new FakeClock();
    return makeEnv({
      store: new SqliteStore(db, clock),
      clock,
      audit: new MemoryAudit(),
      ids,
      ...(shared.key ? { signingKey: shared.key } : {}),
    });
  };

  it("cards, taint, revocations and the kill switch are found as they were left", async () => {
    const file = join(dir, "vault.sqlite");
    const key = generateSigningKey("k1");
    let db = Db.open(file);
    let env = boot(db, { key });
    env.core.catalog.register({ name: "pay.send", actionClass: "money" });
    const grants = [grant("pay.send", ["money"]), grant("fs.read", ["read"])];
    const live = await env.issue(grants, { runId: "run_live" });
    const revoked = await env.issue(grants, { runId: "run_revoked" });
    const tainted = await env.issue(grants, { runId: "run_tainted" });
    await env.core.tokens.revoke(revoked.claims.jti);
    await env.core.taint.observe("run_tainted", { tainted: true, sources: ["web:x.example"] });
    const need = await env.core.gateway.authorize(
      { id: "c", tool: "pay.send", args: { to: "acme", amount: "1" } },
      live.token,
    );
    expect(need.status).toBe("needs-approval");
    const cardId = (need as { cardId: string }).cardId;
    db.close();

    // Restart #1: same signing key, so unrevoked tokens still verify.
    db = Db.open(file);
    env = boot(db, { key });
    env.core.catalog.register({ name: "pay.send", actionClass: "money" });
    const read = { id: "r", tool: "fs.read", args: { path: "/a" } };
    expect((await env.core.gateway.authorize(read, live.token)).status).toBe("allow");
    expect((await env.core.gateway.authorize(read, revoked.token)).status).toBe("deny");
    expect((await env.core.taint.get("run_tainted")).sources).toEqual(["web:x.example"]);
    expect((await env.core.gateway.authorize(read, tainted.token)).status).toBe("allow");
    // The pending card is still there and can be decided.
    expect((await env.core.approvals.get(cardId))?.status).toBe("pending");
    await env.core.approvals.decide(cardId, { decision: "approve", by: "alice", stepUp });

    // Throw the switch, restart: still killed, and only a step-up reset lifts it.
    await env.core.killSwitch.killAll("test");
    db.close();
    db = Db.open(file);
    env = boot(db, { key });
    expect(await env.core.killSwitch.state()).toMatchObject({ killed: true, epoch: 1 });
    expect((await env.core.gateway.authorize(read, live.token)).status).toBe("deny");
    await expect(env.issue(grants)).rejects.toMatchObject({ code: "killed" });
    await env.core.killSwitch.reset("alice", stepUp);
    // Tokens from before the kill stay dead after the reset.
    expect((await env.core.gateway.authorize(read, live.token)).status).toBe("deny");
    expect(
      (await env.issue(grants).then((t) => env.core.gateway.authorize(read, t.token))).status,
    ).toBe("allow");
    db.close();
  });

  it("a restart with a new signing key invalidates every token, and keeps the rest", async () => {
    const file = join(dir, "vault.sqlite");
    let db = Db.open(file);
    let env = boot(db, { key: undefined });
    const { token } = await env.issue([grant("fs.read", ["read"])]);
    await env.core.taint.observe("run_1", { tainted: true, sources: ["web:y.example"] });
    db.close();
    db = Db.open(file);
    env = boot(db, { key: undefined });
    const d = await env.core.gateway.authorize({ id: "r", tool: "fs.read", args: {} }, token);
    expect(d).toMatchObject({ status: "deny" });
    expect((await env.core.taint.get("run_1")).tainted).toBe(true);
    expect(CLEAN_TAINT.tainted).toBe(false);
    db.close();
  });
});
