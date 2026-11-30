import type { EgressRequest } from "@hades/schemas";
import { describe, expect, it } from "vitest";
import { grant, makeEnv, stepUp, type Env } from "./helpers";

/**
 * Token matrix (HV-019): every way a token can be bad, against every entry point that takes one.
 * A token that is refused at one door must be refused at all of them, leave an audit entry, and
 * cause no network traffic.
 */

const GRANTS = [
  grant("fs.read", ["read"]),
  grant("net.fetch", ["read"], { hosts: ["api.example.com"] }),
];

const parts = (t: string): [string, string, string] => t.split(".") as [string, string, string];
const dec = (s: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as Record<string, unknown>;
const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
const flip = (s: string): string => `${s.slice(0, 5)}${s[5] === "A" ? "B" : "A"}${s.slice(6)}`;

interface Kind {
  name: string;
  /** Builds the token; `ok` says the control case, which must be accepted everywhere. */
  make(env: Env): Promise<string>;
  ok?: true;
}

const KINDS: Kind[] = [
  { name: "valid (control)", ok: true, make: async (e) => (await e.issue(GRANTS)).token },
  {
    name: "expired",
    make: async (e) => {
      const { token } = await e.issue(GRANTS, { ttlSeconds: 60 });
      e.clock.advance(61_000);
      return token;
    },
  },
  {
    name: "expires at this very instant",
    make: async (e) => {
      const { token } = await e.issue(GRANTS, { ttlSeconds: 60 });
      e.clock.advance(60_000);
      return token;
    },
  },
  {
    name: "issued in the future (clock moved back)",
    make: async (e) => {
      const { token } = await e.issue(GRANTS);
      e.clock.advance(-5_000);
      return token;
    },
  },
  {
    name: "revoked",
    make: async (e) => {
      const { token, claims } = await e.issue(GRANTS);
      await e.core.tokens.revoke(claims.jti);
      return token;
    },
  },
  {
    name: "claims edited: grants widened",
    make: async (e) => {
      const [h, c, s] = parts((await e.issue([grant("fs.read", ["read"])])).token);
      const claims = dec(c);
      claims.grants = [{ tool: "*", classes: ["read", "money"], constraints: {} }];
      return `${h}.${enc(claims)}.${s}`;
    },
  },
  {
    name: "claims edited: taint cleared",
    make: async (e) => {
      const { token } = await e.issue(GRANTS, { taint: { tainted: true, sources: ["web:x"] } });
      const [h, c, s] = parts(token);
      return `${h}.${enc({ ...dec(c), taint: { tainted: false, sources: [] } })}.${s}`;
    },
  },
  {
    name: "claims edited: expiry extended",
    make: async (e) => {
      const [h, c, s] = parts((await e.issue(GRANTS, { ttlSeconds: 60 })).token);
      e.clock.advance(120_000);
      return `${h}.${enc({ ...dec(c), exp: "2099-01-01T00:00:00.000Z" })}.${s}`;
    },
  },
  {
    name: "claims edited: another run's id",
    make: async (e) => {
      const [h, c, s] = parts((await e.issue(GRANTS)).token);
      return `${h}.${enc({ ...dec(c), sub: "run_victim" })}.${s}`;
    },
  },
  {
    name: "header edited: epoch",
    make: async (e) => {
      const [h, c, s] = parts((await e.issue(GRANTS)).token);
      return `${enc({ ...dec(h), ep: 7 })}.${c}.${s}`;
    },
  },
  {
    name: "signature flipped",
    make: async (e) => {
      const [h, c, s] = parts((await e.issue(GRANTS)).token);
      return `${h}.${c}.${flip(s)}`;
    },
  },
  {
    name: "signature truncated",
    make: async (e) => {
      const [h, c, s] = parts((await e.issue(GRANTS)).token);
      return `${h}.${c}.${s.slice(0, 40)}`;
    },
  },
  {
    name: "signature from another vaultd (same kid, different key)",
    make: async () => (await makeEnv().issue(GRANTS)).token,
  },
  {
    name: "signed under a kid this vaultd does not know",
    make: async (e) => {
      const [h, c, s] = parts((await makeEnv().issue(GRANTS)).token);
      return `${enc({ ...dec(h), kid: "k99" })}.${enc({ ...dec(c), kid: "k99" })}.${s}`;
      void e;
    },
  },
  {
    name: "alg none, empty signature",
    make: async (e) => {
      const [, c] = parts((await e.issue(GRANTS)).token);
      return `${enc({ alg: "none", typ: "hv-cap", kid: "k1", ep: 0 })}.${c}.`;
    },
  },
  {
    name: "alg HS256 (key confusion)",
    make: async (e) => {
      const [, c, s] = parts((await e.issue(GRANTS)).token);
      return `${enc({ alg: "HS256", typ: "hv-cap", kid: "k1", ep: 0 })}.${c}.${s}`;
    },
  },
  {
    name: "issued before a kill, presented after the reset",
    make: async (e) => {
      const { token } = await e.issue(GRANTS);
      await e.core.tokens.killAll("test");
      await e.core.killSwitch.reset("alice", stepUp);
      return token;
    },
  },
  {
    name: "kill switch engaged",
    make: async (e) => {
      const { token } = await e.issue(GRANTS);
      await e.core.tokens.killAll("test");
      return token;
    },
  },
  { name: "garbage text", make: async () => "not a token" },
  { name: "empty string", make: async () => "" },
  {
    name: "two parts",
    make: async (e) => (await e.issue(GRANTS)).token.split(".").slice(0, 2).join("."),
  },
  { name: "four parts", make: async (e) => `${(await e.issue(GRANTS)).token}.AAAA` },
  { name: "not base64url", make: async () => "@@@.@@@.@@@" },
  { name: "oversized", make: async () => `${"a".repeat(40_000)}.${"b".repeat(40_000)}.c` },
  { name: "not a string", make: async () => 12345 as unknown as string },
];

type Door = "verify" | "authorize" | "invoke" | "egress" | "report";
const DOORS: Door[] = ["verify", "authorize", "invoke", "egress", "report"];

/** "allowed" when the door let the token do its job, "refused" otherwise. */
async function knock(env: Env, door: Door, token: string): Promise<"allowed" | "refused"> {
  const call = { id: "c", tool: "fs.read", args: { path: "/a" } };
  const fetchArgs: EgressRequest = {
    method: "GET",
    url: "https://api.example.com/",
    headers: {},
    timeoutMs: 1000,
  };
  switch (door) {
    case "verify":
      return env.core.tokens.verify(token).then(
        () => "allowed",
        () => "refused",
      );
    case "authorize":
      return (await env.core.gateway.authorize(call, token)).status === "allow"
        ? "allowed"
        : "refused";
    case "invoke":
      return (await env.core.gateway.invoke({ id: "c", tool: "net.fetch", args: fetchArgs }, token))
        .status === "ok"
        ? "allowed"
        : "refused";
    case "egress":
      return env.core.egress.fetch(fetchArgs, token).then(
        () => "allowed",
        () => "refused",
      );
    case "report": {
      const before = env.audit.byAction("gateway.report").length;
      await env.core.gateway.report(call, token, { ok: true, summary: "done" });
      return env.audit.byAction("gateway.report").length > before ? "allowed" : "refused";
    }
  }
}

describe("token matrix: every bad token against every door", () => {
  it.each(KINDS.map((k) => [k.name, k] as const))("%s", async (_name, kind) => {
    const env = makeEnv();
    const token = await kind.make(env);
    const results: Record<Door, string> = {} as Record<Door, string>;
    for (const door of DOORS) results[door] = await knock(env, door, token);
    const want = kind.ok ? "allowed" : "refused";
    expect(results).toEqual(Object.fromEntries(DOORS.map((d) => [d, want])));

    if (kind.ok) {
      expect(env.audit.byAction("gateway.deny")).toHaveLength(0);
      return;
    }
    // Refused everywhere, with a record at every door that keeps one, and nothing went out.
    expect(env.transport.requests).toEqual([]);
    const denies = env.audit.byAction("gateway.deny");
    expect(denies).toHaveLength(2); // authorize and invoke
    for (const d of denies) {
      expect(["token", "killed"]).toContain(d.data.code);
      expect(d.subject).toBeUndefined(); // The run is not known when the token is not trusted.
      expect(typeof d.data.reason).toBe("string");
    }
    expect(env.audit.byAction("egress.denied").length).toBeGreaterThanOrEqual(1);
    expect(env.audit.byAction("gateway.report-refused")).toHaveLength(1);
    expect(env.audit.byAction("gateway.allow")).toHaveLength(0);
    expect(env.audit.byAction("gateway.report")).toHaveLength(0);
    // The log carries neither the token nor its signature.
    const tail = String(token)
      .slice(-30)
      .replace(/[^A-Za-z0-9_-]/g, "");
    if (tail.length >= 20) expect(env.audit.dump()).not.toContain(tail);
  });

  it("a refusal never reveals which check failed beyond a fixed, secret-free message", async () => {
    const messages = new Set<string>();
    for (const kind of KINDS.filter((k) => !k.ok)) {
      const env = makeEnv(); // Some kinds engage the kill switch, so each gets its own.
      const token = await kind.make(env);
      await env.core.tokens.verify(token).catch((e: Error) => messages.add(e.message));
    }
    for (const m of messages) {
      expect(m.length).toBeLessThan(60);
      expect(m).not.toMatch(/[A-Za-z0-9_-]{30,}/);
    }
  });
});
