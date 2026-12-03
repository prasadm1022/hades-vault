import {
  ActionClass,
  ApprovalKind,
  canonicalJson,
  hashArgs,
  type Grant,
  type Receipt,
} from "@hades/schemas";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { narrow, resolveGrant, TokenError, VaultdError, type GrantTarget } from "../src/index";
import { params, within } from "./fuzz-kit";
import { grant, makeEnv } from "./helpers";

/**
 * HV-109: token verification, grant narrowing, receipts and argument hashing under random input.
 * The properties are the security claims: a token verifies only as the exact string vaultd signed,
 * narrowing never widens, a receipt is spent once and only for the exact tool and arguments.
 */

// ------------------------------------------------------------------ tokens

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** One random edit of a token string: the kinds of tampering a caller might try. */
const mutation = (token: string, other: string): fc.Arbitrary<string> => {
  const segs = token.split(".");
  const otherSegs = other.split(".");
  return fc.oneof(
    // flip one character
    fc
      .tuple(fc.nat(token.length - 1), fc.constantFrom(...B64))
      .map(([i, ch]) => token.slice(0, i) + ch + token.slice(i + 1)),
    // delete a range
    fc
      .tuple(fc.nat(token.length), fc.integer({ min: 1, max: 40 }))
      .map(([i, n]) => token.slice(0, i) + token.slice(i + n)),
    // insert text anywhere
    fc
      .tuple(fc.nat(token.length), fc.string({ unit: "binary", maxLength: 12 }))
      .map(([i, s]) => token.slice(0, i) + s + token.slice(i)),
    // truncate
    fc.nat(token.length - 1).map((i) => token.slice(0, i)),
    // splice a segment from another valid token (different claims, same key)
    fc
      .tuple(fc.constantFrom(0, 1, 2), fc.boolean())
      .map(([k, _]) => segs.map((s, i) => (i === k ? (otherSegs[i] as string) : s)).join(".")),
    // reorder and repeat segments
    fc.shuffledSubarray(segs, { minLength: 1, maxLength: 3 }).map((a) => a.join(".")),
    fc.constantFrom(
      `${token}.`,
      `.${token}`,
      `${token}.${segs[2]}`,
      `${segs[0]}..${segs[2]}`,
      `${segs[0]}.${segs[1]}.`,
      `${token}=`,
      `${token}\n`,
      ` ${token}`,
      `${token}\0`,
      token.toUpperCase(),
      token.replaceAll("-", "+").replaceAll("_", "/"),
      `${segs[0]}=.${segs[1]}.${segs[2]}`,
    ),
    // arbitrary text, and a huge string
    fc.string({ unit: "binary", maxLength: 600 }),
    fc.integer({ min: 4_000, max: 1_100_000 }).map((n) => "a".repeat(n)),
  );
};

describe("fuzz: a token verifies only as the exact string vaultd signed", () => {
  it("any edit of a valid token is refused with a typed error, or is the token itself", async () => {
    const env = makeEnv();
    const a = await env.issue([grant("fs.read", ["read"])], { runId: "run_a" });
    const b = await env.issue([grant("*", ["read", "write-local"])], {
      runId: "run_b",
      employeeId: "emp_b",
    });
    await fc.assert(
      fc.asyncProperty(mutation(a.token, b.token), async (m) => {
        try {
          const claims = await within(2_000, "verify", env.core.tokens.verify(m));
          // Only the token vaultd issued verifies: no other spelling of it (padding, case, extra
          // dots) and no splice of two tokens.
          expect(m === a.token || m === b.token).toBe(true);
          expect(claims.jti).toBe(m === a.token ? a.claims.jti : b.claims.jti);
        } catch (e) {
          expect(e, `unexpected ${String(e).slice(0, 80)}`).toBeInstanceOf(VaultdError);
        }
      }),
      params("tokens/verify", 300),
    );
  });

  it("through the gateway a mutated token is a denial, never an allow, and never throws", async () => {
    const env = makeEnv();
    const a = await env.issue([grant("fs.read", ["read"])]);
    const b = await env.issue([grant("fs.read", ["read"])], { runId: "run_b" });
    const call = { id: "c", tool: "fs.read", args: { path: "/a" } };
    await fc.assert(
      fc.asyncProperty(mutation(a.token, b.token), async (m) => {
        const d = await within(2_000, "authorize", env.core.gateway.authorize(call, m));
        if (m !== a.token && m !== b.token) expect(d.status).toBe("deny");
      }),
      params("tokens/gateway", 150),
    );
    // The control: the genuine token still works, so the denials above were about the edits.
    expect((await env.core.gateway.authorize(call, a.token)).status).toBe("allow");
  });

  it("non-string tokens and wrong shapes are refused", async () => {
    const env = makeEnv();
    await fc.assert(
      fc.asyncProperty(fc.anything(), async (t) => {
        await expect(env.core.tokens.verify(t as string)).rejects.toBeInstanceOf(TokenError);
      }),
      params("tokens/anything", 200),
    );
  });
});

// ------------------------------------------------------------------ narrowing

const TOOLS = ["*", "fs.*", "fs.read", "fs.write", "git", "net.*", "net.fetch", "pay.send"];
const CALL_TOOLS = ["fs.read", "fs.write", "git", "net.fetch", "pay.send", "exec"];
const ROOTS = ["/a", "/a/b", "/a/b/c", "/ab", "/z/y", "/"];
const HOSTS = [
  "api.example.com",
  "*.example.com",
  "*.example.org",
  "other.test",
  "a.api.example.com",
];
const PATHS = ["/a/x", "/a/b/x", "/a/b/c/d", "/ab/x", "/z/y/q", "/other", "/a", "/"];
const PROBE_HOSTS = [
  "api.example.com",
  "x.example.com",
  "a.api.example.com",
  "example.com",
  "evil.test",
  "other.test",
  "x.example.org",
];

const arbGrant: fc.Arbitrary<Grant> = fc.record({
  tool: fc.constantFrom(...TOOLS),
  classes: fc.subarray([...ActionClass.options], { minLength: 1 }),
  constraints: fc.record(
    {
      roots: fc.subarray(ROOTS, { minLength: 0, maxLength: 3 }),
      hosts: fc.subarray(HOSTS, { minLength: 0, maxLength: 3 }),
      maxCallsPerRun: fc.integer({ min: 1, max: 6 }),
    },
    { requiredKeys: [] },
  ),
});
const arbLayer = fc.array(arbGrant, { minLength: 1, maxLength: 3 });
const arbLayers = fc.array(arbLayer, { minLength: 1, maxLength: 3 });

interface Probe {
  tool: string;
  cls: ActionClass;
  target?: GrantTarget;
}
const arbProbe: fc.Arbitrary<Probe> = fc.record(
  {
    tool: fc.constantFrom(...CALL_TOOLS),
    cls: fc.constantFrom(...ActionClass.options),
    target: fc.record(
      {
        paths: fc.subarray(PATHS, { minLength: 1, maxLength: 2 }),
        hosts: fc.subarray(PROBE_HOSTS, { minLength: 1, maxLength: 2 }),
        requireHosts: fc.boolean(),
      },
      { requiredKeys: [] },
    ),
  },
  { requiredKeys: ["tool", "cls"] },
) as fc.Arbitrary<Probe>;

const allows = (grants: Grant[], p: Probe): boolean =>
  resolveGrant(grants, p.tool, p.cls, p.target) !== undefined;

/**
 * The same call without "this grant must name hosts". That rule is a gate of the gateway, not a
 * permission: a layer with no host list limits nothing, so it is no reason to refuse a call that
 * another layer confines to named hosts. Soundness is judged on the permission, which is what
 * "only narrows" is about; the gate is pinned by its own test below.
 */
const loose = (p: Probe): Probe =>
  p.target?.requireHosts ? { ...p, target: { ...p.target, requireHosts: false } } : p;

describe("fuzz: narrowing only narrows", () => {
  it("what the intersection allows, every layer allows", () => {
    fc.assert(
      fc.property(
        arbLayers,
        fc.array(arbProbe, { minLength: 10, maxLength: 10 }),
        (layers, probes) => {
          const eff = narrow(layers);
          for (const p of probes) {
            if (allows(eff, p)) {
              layers.forEach((l, i) =>
                expect(allows(l, loose(p)), `layer ${i} for ${JSON.stringify(p)}`).toBe(true),
              );
            }
          }
        },
      ),
      params("grants/sound", 400),
    );
  });

  it("adding a layer never widens, and the order of the layers does not matter", () => {
    fc.assert(
      fc.property(
        arbLayers,
        arbLayer,
        fc.array(arbProbe, { minLength: 10, maxLength: 10 }),
        (layers, extra, probes) => {
          const base = narrow(layers);
          const more = narrow([...layers, extra]);
          const reversed = narrow([...layers].reverse());
          for (const p of probes) {
            if (allows(more, p)) expect(allows(base, loose(p))).toBe(true);
            expect(allows(reversed, p), JSON.stringify(p)).toBe(allows(base, p));
          }
        },
      ),
      params("grants/monotone", 400),
    );
  });

  it("a call to a network host needs a grant that names hosts, and an intersection can supply the names", () => {
    const open: Grant = { tool: "*", classes: ["read"], constraints: {} };
    const named: Grant = {
      tool: "*",
      classes: ["read"],
      constraints: { hosts: ["*.example.com"] },
    };
    const to = (hosts: string[]): GrantTarget => ({ hosts, requireHosts: true });
    // No layer names hosts: a network call is refused, as the gateway requires.
    expect(
      resolveGrant(narrow([[open], [open]]), "net.fetch", "read", to(["a.example.com"])),
    ).toBeUndefined();
    // One layer names them: the call is allowed to those hosts and to no others.
    const eff = narrow([[open], [named]]);
    expect(resolveGrant(eff, "net.fetch", "read", to(["a.example.com"]))).toBeDefined();
    expect(resolveGrant(eff, "net.fetch", "read", to(["evil.test"]))).toBeUndefined();
    expect(resolveGrant(eff, "net.fetch", "read", to(["example.com"]))).toBeUndefined();
  });

  it("narrowing is idempotent: repeating a layer or re-narrowing the result changes nothing", () => {
    fc.assert(
      fc.property(
        arbLayers,
        fc.array(arbProbe, { minLength: 10, maxLength: 10 }),
        (layers, probes) => {
          const base = narrow(layers);
          const twice = narrow([base, base]);
          const doubled = narrow([...layers, ...layers]);
          for (const p of probes) {
            expect(allows(twice, p)).toBe(allows(base, p));
            expect(allows(doubled, p)).toBe(allows(base, p));
          }
        },
      ),
      params("grants/idempotent", 300),
    );
  });

  it("one layer narrows to itself, and the call cap of an intersection is the smaller one", () => {
    fc.assert(
      fc.property(
        arbLayer,
        fc.array(arbProbe, { minLength: 10, maxLength: 10 }),
        (layer, probes) => {
          const one = narrow([layer]);
          for (const p of probes) expect(allows(one, p)).toBe(allows(layer, p));
        },
      ),
      params("grants/identity", 300),
    );
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 9 }), fc.integer({ min: 1, max: 9 }), (c1, c2) => {
        const g = (n: number): Grant => ({
          tool: "fs.read",
          classes: ["read"],
          constraints: { maxCallsPerRun: n },
        });
        const eff = narrow([[g(c1)], [g(c2)]]);
        expect(eff).toHaveLength(1);
        expect(eff[0]?.constraints.maxCallsPerRun).toBe(Math.min(c1, c2));
      }),
      params("grants/caps", 100),
    );
  });

  it("hostile grants are refused or normalised, never thrown as something else", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.array(
            fc.record({
              tool: fc.oneof(
                fc.string({ maxLength: 20 }),
                fc.constantFrom("*", "fs.*", "f*", "", "fs.", "*.*", "FS.READ"),
              ),
              classes: fc.subarray([...ActionClass.options], { minLength: 1 }),
              constraints: fc.record(
                {
                  roots: fc.array(
                    fc.oneof(
                      fc.string({ maxLength: 24 }),
                      fc.constantFrom("/", "/a/../b", "rel", "C:\\x", "/a\0b", "//a///b/"),
                    ),
                    { maxLength: 3 },
                  ),
                  hosts: fc.array(
                    fc.oneof(
                      fc.string({ maxLength: 24 }),
                      fc.constantFrom("*", "*.", "*.*.x", "A.B", "a b"),
                    ),
                    { maxLength: 3 },
                  ),
                },
                { requiredKeys: [] },
              ),
            }),
            { minLength: 1, maxLength: 3 },
          ),
          { minLength: 1, maxLength: 3 },
        ),
        (layers) => {
          try {
            narrow(layers as Grant[][]);
          } catch (e) {
            expect(e).toBeInstanceOf(VaultdError);
          }
        },
      ),
      params("grants/hostile", 400),
    );
  });
});

// ------------------------------------------------------------------ receipts and hashing

const arbArgs = fc.dictionary(fc.string({ maxLength: 8 }), fc.jsonValue({ maxDepth: 3 }), {
  maxKeys: 5,
});
const arbTool = fc.constantFrom("git", "pay.send", "deploy.staging", "net.fetch");

async function newBook() {
  const env = makeEnv();
  return { env, book: env.core.receipts };
}

describe("fuzz: a receipt is spent once, for the exact tool and arguments", () => {
  it("random wrong attempts burn nothing, the right one succeeds exactly once", async () => {
    await fc.assert(
      fc.asyncProperty(
        arbTool,
        arbArgs,
        fc.array(fc.tuple(arbTool, arbArgs), { maxLength: 4 }),
        async (tool, args, wrong) => {
          const { book } = await newBook();
          const r = await book.mint({ tool, args, actionClass: "write-external" });
          for (const [t2, a2] of wrong) {
            if (hashArgs(t2, a2) === hashArgs(tool, args)) continue; // the same call, spelt differently
            await expect(book.consume(r, t2, a2)).rejects.toThrow(/different/);
          }
          await expect(book.consume(r, tool, args)).resolves.toMatchObject({ id: r.id });
          await expect(book.consume(r, tool, args)).rejects.toThrow(/already used/);
        },
      ),
      params("receipts/wrong", 80, 5),
    );
  });

  it("a receipt with any field changed is not the receipt vaultd signed, and spends nothing", async () => {
    await fc.assert(
      fc.asyncProperty(
        arbTool,
        arbArgs,
        // `usedAt` is not among them: it is not signed, and vaultd reads it from its own record,
        // never from the copy that is presented, so changing it on the copy changes nothing.
        fc.constantFrom(
          "id",
          "tool",
          "argsHash",
          "actionClass",
          "issuedAt",
          "expiresAt",
          "signature",
          "cardId",
        ),
        fc.oneof(
          fc.string({ maxLength: 30 }),
          fc.constantFrom("money", "read", "2999-01-01T00:00:00.000Z", "x".repeat(200)),
        ),
        async (tool, args, field, value) => {
          const { book } = await newBook();
          const r = await book.mint({ tool, args, actionClass: "write-external" });
          const forged = { ...r, [field]: value } as unknown as Receipt;
          if (canonicalJson(forged) !== canonicalJson(r)) {
            await expect(book.consume(forged, tool, args)).rejects.toThrow();
          }
          // The genuine receipt is untouched by the refused attempt.
          await expect(book.consume(r, tool, args)).resolves.toBeDefined();
        },
      ),
      params("receipts/forged", 80, 5),
    );
  });

  it("parallel attempts on one receipt: exactly one wins", async () => {
    await fc.assert(
      fc.asyncProperty(arbTool, arbArgs, fc.integer({ min: 2, max: 8 }), async (tool, args, n) => {
        const { book } = await newBook();
        const r = await book.mint({ tool, args, actionClass: "write-external" });
        const results = await Promise.allSettled(
          Array.from({ length: n }, () => book.consume(r, tool, args)),
        );
        expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      }),
      params("receipts/race", 60, 5),
    );
  });

  it("a random order of attempts over many receipts: each is spent once, for its own call only", async () => {
    const pool: Array<[string, Record<string, unknown>]> = [
      ["git", { subcommand: "push", remote: "origin" }],
      ["git", { subcommand: "push", remote: "other" }],
      ["pay.send", { to: "acme", amount: "100" }],
      ["pay.send", { to: "acme", amount: "1000" }],
      ["deploy.staging", {}],
    ];
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.nat(pool.length - 1), { minLength: 1, maxLength: 5 }),
        fc.array(fc.tuple(fc.nat(4), fc.nat(pool.length - 1), fc.boolean()), { maxLength: 24 }),
        async (minted, ops) => {
          const { book } = await newBook();
          const receipts = await Promise.all(
            minted.map((i) =>
              book.mint({
                tool: (pool[i] as [string, unknown])[0],
                args: (pool[i] as [string, unknown])[1],
                actionClass: "write-external",
              }),
            ),
          );
          const used = receipts.map(() => 0);
          // Operations run in random order, some in parallel batches of two.
          for (let k = 0; k < ops.length;) {
            const batch = ops.slice(k, k + (ops[k]?.[2] ? 2 : 1));
            k += batch.length;
            const settled = await Promise.allSettled(
              batch.map(([r, c]) => {
                const rec = receipts[r % receipts.length] as Receipt;
                const [tool, args] = pool[c] as [string, Record<string, unknown>];
                return book.consume(rec, tool, args);
              }),
            );
            settled.forEach((res, n) => {
              const [r, c] = batch[n] as [number, number, boolean];
              const idx = r % receipts.length;
              const own = minted[idx] as number;
              const sameCall =
                hashArgs(...(pool[own] as [string, unknown])) ===
                hashArgs(...(pool[c] as [string, unknown]));
              if (res.status === "fulfilled") {
                expect(sameCall, "a receipt was spent for another call").toBe(true);
                used[idx] = (used[idx] as number) + 1;
              }
            });
          }
          for (const n of used) expect(n).toBeLessThanOrEqual(1);
        },
      ),
      params("receipts/model", 100, 5),
    );
  });

  it("receipts do not survive their lifetime", async () => {
    await fc.assert(
      fc.asyncProperty(
        arbTool,
        arbArgs,
        fc.integer({ min: 0, max: 3_600_000 }),
        async (tool, args, wait) => {
          const { env, book } = await newBook();
          const r = await book.mint({ tool, args, actionClass: "write-external" });
          env.clock.advance(wait);
          const out = book.consume(r, tool, args);
          if (wait >= 5 * 60_000) await expect(out).rejects.toThrow(/expired/);
          else await expect(out).resolves.toBeDefined();
        },
      ),
      params("receipts/expiry", 60, 5),
    );
  });
});

describe("fuzz: hashArgs is the identity of a call", () => {
  it("is the same for any key order and any JSON round trip, and differs for different calls", () => {
    const noNegZero = (v: unknown): unknown =>
      JSON.parse(JSON.stringify(v), (_k, x) => (Object.is(x, -0) ? 0 : x));
    fc.assert(
      fc.property(arbTool, arbArgs, arbTool, arbArgs, (t1, a1, t2, a2) => {
        const x = noNegZero(a1) as Record<string, unknown>;
        const y = noNegZero(a2) as Record<string, unknown>;
        const shuffled = Object.fromEntries(Object.entries(x).reverse());
        expect(hashArgs(t1, shuffled)).toBe(hashArgs(t1, x));
        expect(hashArgs(t1, JSON.parse(JSON.stringify(x)))).toBe(hashArgs(t1, x));
        const same = t1 === t2 && JSON.stringify(sortDeep(x)) === JSON.stringify(sortDeep(y));
        expect(hashArgs(t1, x) === hashArgs(t2, y)).toBe(same);
      }),
      params("hashargs/identity", 400),
    );
  });

  it("refuses what is not JSON instead of hashing it, and never hangs", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const bad of [
      NaN,
      Infinity,
      -Infinity,
      10n,
      () => 1,
      Symbol("x"),
      { a: NaN },
      [Infinity],
      { a: 1n },
      cyclic,
      [cyclic],
    ]) {
      expect(() => hashArgs("t", bad), String(typeof bad)).toThrow(TypeError);
    }
    // A missing value is not a refusal: it hashes as "no arguments", which no real call can be
    // (the gateway only takes an object), and `undefined` members vanish as they do in JSON.
    expect(hashArgs("t", undefined)).not.toBe(hashArgs("t", {}));
    expect(hashArgs("t", { a: undefined })).toBe(hashArgs("t", {}));
    const deep: unknown[] = [];
    let cur = deep;
    for (let i = 0; i < 5_000; i++) {
      const next: unknown[] = [];
      cur.push(next);
      cur = next;
    }
    // A deeply nested value is refused or hashed, but the process stays up.
    try {
      expect(hashArgs("t", deep)).toMatch(/^[0-9a-f]{64}$/);
    } catch (e) {
      expect(e).toBeInstanceOf(RangeError);
    }
  });
});

function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v !== null && typeof v === "object")
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, x]) => [k, sortDeep(x)]),
    );
  return v;
}

describe("fuzz: no card the runtime can create becomes a receipt", () => {
  it("random cards through the port, approved by a person, are never redeemable", async () => {
    const arbBase = fc.record(
      {
        kind: fc.constantFrom(...ApprovalKind.options),
        actionClass: fc.constantFrom(...ActionClass.options),
        title: fc.string({ maxLength: 40 }),
        summary: fc.string({ maxLength: 80 }),
        facts: fc.dictionary(fc.string({ maxLength: 8 }), fc.string({ maxLength: 20 }), {
          maxKeys: 3,
        }),
        requestedBy: fc.constantFrom("run_1", "emp_1", "x"),
        requires: fc.record({ stepUp: fc.boolean(), secondApprover: fc.boolean() }),
      },
      { requiredKeys: ["kind", "title", "summary", "requestedBy", "requires"] },
    );
    // A decision binding is a name and a hash together, or nothing: the names include real tools.
    const arbBinding = fc.oneof(
      fc.constant({}),
      fc.record({
        tool: fc.constantFrom(
          "git",
          "pay.send",
          "deploy.staging",
          "net.fetch",
          "org.hire",
          "x",
          "",
          "*",
          "fs.*",
          "a b",
        ),
        argsHash: fc.oneof(
          fc.constantFrom(
            hashArgs("pay.send", { to: "acme", amount: "100" }),
            hashArgs("git", { subcommand: "push" }),
            hashArgs("org.hire", { role: "x" }),
          ),
          fc.stringMatching(/^[0-9a-f]{64}$/),
          fc.string({ maxLength: 10 }),
        ),
      }),
    );
    const arbCard = fc.tuple(arbBase, arbBinding).map(([base, bind]) => ({ ...base, ...bind }));
    const calls: Array<[string, Record<string, unknown>]> = [
      ["pay.send", { to: "acme", amount: "100" }],
      ["git", { subcommand: "push" }],
      ["org.hire", { role: "x" }],
    ];
    let created = 0;
    await fc.assert(
      fc.asyncProperty(arbCard, async (card) => {
        const env = makeEnv();
        env.core.catalog.register({ name: "pay.send", actionClass: "money" });
        let made;
        try {
          made = await env.core.approvals.request(card as never);
        } catch (e) {
          expect(e).toBeInstanceOf(VaultdError);
          return;
        }
        created++;
        try {
          await env.core.approvals.decide(made.id, {
            decision: "approve",
            by: "alice",
            stepUp: { method: "passphrase", passphrase: "correct horse battery staple" },
          });
        } catch (e) {
          expect(e).toBeInstanceOf(VaultdError);
        }
        // Whoever asks, with whatever call and identity, an approved card of this kind is no receipt.
        for (const [tool, args] of calls) {
          for (const who of [
            { runId: "run_1", employeeId: "emp_1", tokenId: "tok_1" },
            { runId: made.requestedBy, employeeId: "emp_1", tokenId: made.id },
            { runId: made.requestedBy, employeeId: made.requestedBy, tokenId: "tok_1" },
          ]) {
            await expect(
              env.core.approvals.redeem(made.id, tool, args, who),
            ).rejects.toBeInstanceOf(VaultdError);
          }
        }
        expect(env.audit.byAction("receipt.minted")).toHaveLength(0);
      }),
      params("cards/decision", 120, 5),
    );
    expect(created).toBeGreaterThan(20);
  });
});
