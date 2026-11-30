import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  generateSigningKey,
  GrantError,
  KillSwitch,
  KillSwitchError,
  MAX_TOKEN_BYTES,
  TokenError,
  TokenService,
} from "../src/index";
import { grant, makeEnv, PASS, SeqIds, stepUp } from "./helpers";

const b64 = (v: unknown): string =>
  Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
const decode = (s: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as Record<string, unknown>;
const G = [grant("fs.read", ["read"], { roots: ["/work"] })];

describe("token issue and verify", () => {
  it("round-trips claims with the narrowed grants", async () => {
    const env = makeEnv();
    const { token, claims } = await env.issue(G, {
      layers: [[grant("fs.*", ["read", "write-local"])], G],
    });
    expect(token.split(".")).toHaveLength(3);
    const header = decode(token.split(".")[0] as string);
    expect(header).toMatchObject({ alg: "EdDSA", typ: "hv-cap", kid: "k1" });
    const verified = await env.core.tokens.verify(token);
    expect(verified).toEqual(claims);
    expect(verified.grants).toEqual([
      { tool: "fs.read", classes: ["read"], constraints: { roots: ["/work"] } },
    ]);
    expect(verified.sub).toBe("run_1");
  });

  it("audits issuance without the token", async () => {
    const env = makeEnv();
    const { token } = await env.issue(G);
    expect(env.audit.last("token.issued")?.data).toMatchObject({ grants: 1, tainted: false });
    expect(env.audit.dump()).not.toContain(token);
  });

  it("refuses expired tokens at the expiry instant, accepts just before", async () => {
    const env = makeEnv();
    const { token } = await env.issue(G, { ttlSeconds: 60 });
    env.clock.advance(59_999);
    await expect(env.core.tokens.verify(token)).resolves.toBeDefined();
    env.clock.advance(1);
    await expect(env.core.tokens.verify(token)).rejects.toThrow(/expired/);
  });

  it("refuses not-yet-valid tokens (clock moved back)", async () => {
    const env = makeEnv();
    const { token } = await env.issue(G);
    env.clock.advance(-10_000);
    await expect(env.core.tokens.verify(token)).rejects.toThrow(/not yet valid/);
  });

  it("refuses revoked tokens, and only that token", async () => {
    const env = makeEnv();
    const a = await env.issue(G);
    const b = await env.issue(G, { runId: "run_2" });
    await env.core.tokens.revoke(a.claims.jti);
    await expect(env.core.tokens.verify(a.token)).rejects.toThrow(/revoked/);
    await expect(env.core.tokens.verify(b.token)).resolves.toBeDefined();
    expect(env.audit.last("token.revoked")?.subject).toBe(a.claims.jti);
  });

  it("refuses a tampered payload, header or signature", async () => {
    const env = makeEnv();
    const { token } = await env.issue(G);
    const [h, c, s] = token.split(".") as [string, string, string];
    // Widen the grant and keep the old signature.
    const claims = decode(c);
    claims.grants = [{ tool: "*", classes: ["money", "irreversible", "read"], constraints: {} }];
    await expect(env.core.tokens.verify(`${h}.${b64(claims)}.${s}`)).rejects.toThrow(/signature/);
    // Extend the lifetime.
    const longer = { ...decode(c), exp: "2099-01-01T00:00:00.000Z" };
    await expect(env.core.tokens.verify(`${h}.${b64(longer)}.${s}`)).rejects.toThrow(/signature/);
    // Clear the taint claim of a tainted token.
    const dirty = await env.issue(G, {
      runId: "run_t",
      taint: { tainted: true, sources: ["web:x.org"] },
    });
    const [dh, dc, ds] = dirty.token.split(".") as [string, string, string];
    const clean = { ...decode(dc), taint: { tainted: false, sources: [] } };
    await expect(env.core.tokens.verify(`${dh}.${b64(clean)}.${ds}`)).rejects.toThrow(/signature/);
    // Change the epoch in the header.
    const hdr = { ...decode(h), ep: 99 };
    await expect(env.core.tokens.verify(`${b64(hdr)}.${c}.${s}`)).rejects.toThrow(/signature/);
    // Flip one signature bit.
    const sig = Buffer.from(s, "base64url");
    sig[0] = (sig[0] as number) ^ 1;
    await expect(env.core.tokens.verify(`${h}.${c}.${sig.toString("base64url")}`)).rejects.toThrow(
      /signature/,
    );
  });

  it("refuses other algorithms, including none and HMAC confusion", async () => {
    const env = makeEnv();
    const { token } = await env.issue(G);
    const [h, c, s] = token.split(".") as [string, string, string];
    for (const alg of ["none", "HS256", "RS256", "ES256", "eddsa", ""]) {
      const hdr = { ...decode(h), alg };
      await expect(env.core.tokens.verify(`${b64(hdr)}.${c}.${s}`)).rejects.toThrow(/header/);
      await expect(env.core.tokens.verify(`${b64(hdr)}.${c}.`)).rejects.toThrow(TokenError);
    }
    // Extra header fields (jku, jwk, crit...) are refused outright.
    await expect(
      env.core.tokens.verify(`${b64({ ...decode(h), jku: "http://evil" })}.${c}.${s}`),
    ).rejects.toThrow(/header/);
    await expect(
      env.core.tokens.verify(`${b64({ ...decode(h), typ: "JWT" })}.${c}.${s}`),
    ).rejects.toThrow(/header/);
  });

  it("refuses a token signed by another key, even with the same kid", async () => {
    const env = makeEnv();
    const { token } = await env.issue(G);
    const [h, c] = token.split(".") as [string, string];
    const evil = generateKeyPairSync("ed25519");
    const sig = sign(null, Buffer.from(`${h}.${c}`, "ascii"), evil.privateKey).toString(
      "base64url",
    );
    await expect(env.core.tokens.verify(`${h}.${c}.${sig}`)).rejects.toThrow(/signature/);
    // And a token from a whole other vaultd instance.
    const other = makeEnv({ signingKey: generateSigningKey("k1") });
    const foreign = await other.issue(G);
    await expect(env.core.tokens.verify(foreign.token)).rejects.toThrow(/signature/);
    // Unknown kid.
    const third = makeEnv({ signingKey: generateSigningKey("k9") });
    await expect(env.core.tokens.verify((await third.issue(G)).token)).rejects.toThrow(
      /unknown signing key/,
    );
  });

  it("accepts rotated keys listed for verification only", async () => {
    const oldKey = generateSigningKey("old");
    const old = makeEnv({ signingKey: oldKey });
    const { token } = await old.issue(G);
    const newKey = generateSigningKey("new");
    const deps = {
      clock: old.clock,
      ids: new SeqIds(),
      store: old.store,
      audit: old.audit,
      killSwitch: old.core.killSwitch,
    };
    const rotated = new TokenService({
      ...deps,
      signingKey: newKey,
      verifyKeys: [{ kid: "old", publicKey: oldKey.publicKey }],
    });
    await expect(rotated.verify(token)).resolves.toBeDefined();
    // Without the old public key the old token is unknown; the verify-only key cannot sign.
    const dropped = new TokenService({ ...deps, signingKey: newKey });
    await expect(dropped.verify(token)).rejects.toThrow(/unknown signing key/);
    const fresh = await rotated.issue({
      runId: "r",
      employeeId: "e",
      layers: [G],
      taint: { tainted: false, sources: [] },
      ttlSeconds: 60,
    });
    expect(decode(fresh.token.split(".")[0] as string).kid).toBe("new");
    expect(
      () => new TokenService({ ...deps, signingKey: { kid: "x", publicKey: oldKey.publicKey } }),
    ).toThrow(/private key/);
  });

  it("refuses malformed, oversized and non-canonical tokens", async () => {
    const env = makeEnv();
    const { token } = await env.issue(G);
    const bad = [
      "",
      "a",
      "a.b",
      "a.b.c.d",
      "...",
      `${token}.x`,
      "!!.@@.##",
      " ".repeat(10),
      "x".repeat(MAX_TOKEN_BYTES + 1),
    ];
    for (const t of bad) await expect(env.core.tokens.verify(t)).rejects.toThrow(TokenError);
    await expect(env.core.tokens.verify(undefined as unknown as string)).rejects.toThrow(
      TokenError,
    );
    await expect(env.core.tokens.verify(`${token}=`)).rejects.toThrow(TokenError);
    const [h, c, s] = token.split(".") as [string, string, string];
    await expect(env.core.tokens.verify(`${h}=.${c}.${s}`)).rejects.toThrow(TokenError);
  });

  it("refuses claims with unknown fields, even when correctly signed", async () => {
    const env = makeEnv();
    const key = generateSigningKey("k1");
    const solo = makeEnv({ signingKey: key });
    const { token } = await solo.issue(G);
    const [h, c] = token.split(".") as [string, string];
    const claims = { ...decode(c), isAdmin: true };
    const body = `${h}.${b64(claims)}`;
    const sig = sign(null, Buffer.from(body, "ascii"), key.privateKey!).toString("base64url");
    await expect(solo.core.tokens.verify(`${body}.${sig}`)).rejects.toThrow(/invalid claims/);
    void env;
  });

  it("refuses a kid that disagrees between header and claims", async () => {
    const key = generateSigningKey("k1");
    const env = makeEnv({ signingKey: key });
    const { token } = await env.issue(G);
    const [h, c] = token.split(".") as [string, string];
    const body = `${h}.${b64({ ...decode(c), kid: "other" })}`;
    const sig = sign(null, Buffer.from(body, "ascii"), key.privateKey!).toString("base64url");
    await expect(env.core.tokens.verify(`${body}.${sig}`)).rejects.toThrow(/kid mismatch/);
  });
});

describe("issue refusals", () => {
  it("refuses invalid requests and unknown request fields", async () => {
    const env = makeEnv();
    const base = {
      runId: "run_1",
      employeeId: "e",
      layers: [G],
      taint: { tainted: false, sources: [] },
      ttlSeconds: 60,
    };
    await expect(env.core.tokens.issue({ ...base, ttlSeconds: 0 })).rejects.toThrow(TokenError);
    await expect(env.core.tokens.issue({ ...base, ttlSeconds: 1.5 })).rejects.toThrow(TokenError);
    await expect(env.core.tokens.issue({ ...base, ttlSeconds: 86_401 })).rejects.toThrow(/ttl/);
    await expect(env.core.tokens.issue({ ...base, layers: [] })).rejects.toThrow(TokenError);
    await expect(env.core.tokens.issue({ ...base, runId: "bad id" })).rejects.toThrow(TokenError);
    await expect(env.core.tokens.issue({ ...base, extra: 1 } as never)).rejects.toThrow(TokenError);
    await expect(
      env.core.tokens.issue({ ...base, layers: [[grant("f*", ["read"])]] }),
    ).rejects.toThrow(GrantError);
  });

  it("an empty intersection issues a token that allows nothing", async () => {
    const env = makeEnv();
    const { claims } = await env.issue([], {
      layers: [[grant("fs.read", ["read"])], [grant("fs.write", ["write-local"])]],
    });
    expect(claims.grants).toEqual([]);
  });

  it("the token's grants are the narrowed layers, never wider than any layer", async () => {
    const env = makeEnv();
    const { claims } = await env.issue([], {
      layers: [
        [grant("*", ["read", "money"])],
        [grant("fs.*", ["read"], { roots: ["/w"] })],
        [grant("fs.read", ["read", "irreversible"])],
      ],
    });
    expect(claims.grants).toEqual([
      { tool: "fs.read", classes: ["read"], constraints: { roots: ["/w"] } },
    ]);
  });
});

describe("kill switch and epochs", () => {
  it("killAll invalidates every outstanding token and blocks issuance until reset with step-up", async () => {
    const env = makeEnv();
    const a = await env.issue(G);
    const b = await env.issue(G, { runId: "run_2" });
    await env.core.tokens.killAll("operator pressed the button");
    await expect(env.core.tokens.verify(a.token)).rejects.toThrow(KillSwitchError);
    await expect(env.core.tokens.verify(b.token)).rejects.toThrow(KillSwitchError);
    await expect(env.issue(G)).rejects.toThrow(KillSwitchError);
    expect(env.audit.last("token.refused")?.data).toMatchObject({ reason: "killed" });
    expect(env.audit.last("kill.all")?.data).toMatchObject({
      reason: "operator pressed the button",
      epoch: 1,
    });

    // Reset needs step-up: wrong and missing proofs are refused and audited.
    await expect(env.core.killSwitch.reset("alice", undefined)).rejects.toThrow(/step-up/);
    await expect(
      env.core.killSwitch.reset("alice", { method: "passphrase", passphrase: "nope" }),
    ).rejects.toThrow(/step-up/);
    expect(env.audit.byAction("kill.reset-refused")).toHaveLength(2);
    await expect(env.issue(G)).rejects.toThrow(KillSwitchError);

    await env.core.killSwitch.reset("alice", stepUp);
    expect(env.audit.last("kill.reset")?.actor).toBe("alice");
    // Old tokens stay dead after the reset: the epoch is not rolled back.
    await expect(env.core.tokens.verify(a.token)).rejects.toThrow(/predates the kill switch/);
    const fresh = await env.issue(G);
    await expect(env.core.tokens.verify(fresh.token)).resolves.toBeDefined();
  });

  it("survives a restart: state is read from the store", async () => {
    const env = makeEnv();
    const a = await env.issue(G);
    await env.core.tokens.killAll("x");
    const ks = new KillSwitch({
      store: env.store,
      audit: env.audit,
      clock: env.clock,
      presence: env.core.presence,
    });
    const restarted = new TokenService({
      signingKey: generateSigningKey("k2"),
      verifyKeys: [env.core.tokens["opts"].signingKey],
      clock: env.clock,
      ids: new SeqIds(),
      store: env.store,
      audit: env.audit,
      killSwitch: ks,
    });
    expect(await ks.state()).toMatchObject({ killed: true, epoch: 1 });
    await expect(restarted.verify(a.token)).rejects.toThrow(KillSwitchError);
  });

  it("a corrupt kill record fails closed", async () => {
    const env = makeEnv();
    const a = await env.issue(G);
    await env.store.put("kill/state", { epoch: "x", killed: "maybe" });
    await expect(env.core.tokens.verify(a.token)).rejects.toThrow(KillSwitchError);
    await expect(env.issue(G)).rejects.toThrow(KillSwitchError);
  });

  it("repeated kills keep raising the epoch", async () => {
    const env = makeEnv();
    await env.core.tokens.killAll("1");
    await env.core.tokens.killAll("2");
    expect((await env.core.killSwitch.state()).epoch).toBe(2);
    await env.core.killSwitch.reset("alice", { method: "passphrase", passphrase: PASS });
    expect(await env.core.killSwitch.state()).toEqual({ epoch: 2, killed: false });
  });
});
