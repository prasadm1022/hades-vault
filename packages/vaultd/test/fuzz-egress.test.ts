import { BlockList, isIP } from "node:net";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { classifyAddress, hostAllowed, parseIPv6, VaultdError } from "../src/index";
import { params, within } from "./fuzz-kit";
import { grant, makeEnv, reply, type Env } from "./helpers";

/**
 * HV-109: egress address classification and the URL checks, under odd IPv4 and IPv6 spellings,
 * userinfo, ports, unicode hosts, redirects and DNS answers. The oracle for "is this address
 * routable" is Node's own `BlockList` over the IANA special-purpose ranges, written out here
 * separately from the table in `ip.ts`, so a slip in either shows as a difference.
 */

// ------------------------------------------------------------------ oracle

const V4_BLOCKS: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4], // includes 255.255.255.255
];
const V6_BLOCKS: Array<[string, number]> = [
  ["::", 96], // unspecified, loopback and the IPv4-compatible range
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
];
const bl4 = new BlockList();
for (const [a, n] of V4_BLOCKS) bl4.addSubnet(a, n, "ipv4");
const bl6 = new BlockList();
for (const [a, n] of V6_BLOCKS) bl6.addSubnet(a, n, "ipv6");

const dotted = (n: number): string =>
  [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
const blocked4 = (n: number): boolean => bl4.check(dotted(n), "ipv4");

/** The 8 groups of a 128-bit value. */
const groupsOf = (v: bigint): number[] =>
  Array.from({ length: 8 }, (_, i) => Number((v >> BigInt(16 * (7 - i))) & 0xffffn));
const MAPPED = 0xffffn << 32n;
const blocked6 = (v: bigint): boolean => {
  if (v >> 32n === 0xffffn) return blocked4(Number(v & 0xffffffffn)); // IPv4-mapped: the inner address
  return bl6.check(
    groupsOf(v)
      .map((g) => g.toString(16))
      .join(":"),
    "ipv6",
  );
};

// ------------------------------------------------------------------ generators

const u32 = fc.integer({ min: 0, max: 0xffffffff });
const blockEdge4 = fc
  .constantFrom(...V4_BLOCKS)
  .chain(([a, bits]) => {
    const base = a.split(".").reduce((x, o) => x * 256 + Number(o), 0);
    const size = 2 ** (32 - bits);
    return fc.constantFrom(
      base - 2,
      base - 1,
      base,
      base + 1,
      base + size - 1,
      base + size,
      base + size + 1,
    );
  })
  .filter((n) => n >= 0 && n <= 0xffffffff);
const inBlock4 = fc.constantFrom(...V4_BLOCKS).chain(([a, bits]) => {
  const base = a.split(".").reduce((x, o) => x * 256 + Number(o), 0);
  return fc.integer({ min: 0, max: 2 ** (32 - bits) - 1 }).map((off) => base + off);
});
const addr4 = fc.oneof(u32, blockEdge4, inBlock4);

const bigBits = (bits: number): fc.Arbitrary<bigint> =>
  fc.bigInt({ min: 0n, max: (1n << BigInt(bits)) - 1n });

const u128 = fc.tuple(bigBits(64), bigBits(64)).map(([hi, lo]) => (hi << 64n) | lo);
const inBlock6 = fc.constantFrom(...V6_BLOCKS).chain(([a, bits]) => {
  const base = parseIPv6(a) as bigint;
  return bigBits(128 - bits).map((off) => base + off);
});
const mapped6 = addr4.map((n) => MAPPED | BigInt(n));
const addr6 = fc.oneof(
  u128,
  inBlock6,
  mapped6,
  u128.map((v) => v & ~(0xffffn << 112n)),
);

/** One text spelling of a 128-bit value: full, compressed at any run of zero groups, upper case, with an IPv4 tail. */
const spell6 = (v: bigint): fc.Arbitrary<string> => {
  const g = groupsOf(v);
  return fc
    .tuple(fc.boolean(), fc.boolean(), fc.boolean(), fc.nat(7), fc.nat(8))
    .map(([pad, upper, v4tail, from, len]) => {
      const hex = (x: number): string => (pad ? x.toString(16).padStart(4, "0") : x.toString(16));
      let parts = g.map(hex);
      let tail = "";
      if (v4tail) {
        tail = dotted(((g[6] as number) << 16) | (g[7] as number));
        parts = parts.slice(0, 6);
      }
      // Compress a run of zero groups, if the chosen run is all zeros.
      let head = parts;
      let rest: string[] = [];
      let compressed = false;
      const end = Math.min(from + len, parts.length);
      if (end - from >= 1 && g.slice(from, end).every((x) => x === 0) && from < parts.length) {
        head = parts.slice(0, from);
        rest = parts.slice(end);
        compressed = true;
      }
      let text = compressed
        ? `${head.join(":")}::${rest.join(":")}${tail ? (rest.length ? ":" : "") + tail : ""}`
        : `${parts.join(":")}${tail ? `:${tail}` : ""}`;
      if (compressed && !rest.length && tail) text = `${head.join(":")}::${tail}`;
      return upper ? text.toUpperCase() : text;
    });
};

// ------------------------------------------------------------------ the classifier

describe("fuzz: classifyAddress against the IANA ranges", () => {
  it("every IPv4 address is judged as the registry says", () => {
    fc.assert(
      fc.property(addr4, (n) => {
        const v = classifyAddress(dotted(n));
        expect(v.ok, dotted(n)).toBe(!blocked4(n));
      }),
      params("egress/v4", 3000),
    );
  });

  it("every spelling of an IPv6 address parses to the same value and is judged as the registry says", () => {
    let judged = 0;
    let blockedSeen = 0;
    fc.assert(
      fc.property(
        addr6.chain((v) => fc.tuple(fc.constant(v), spell6(v))),
        ([v, text]) => {
          if (isIP(text) !== 6) return; // a spelling Node itself calls invalid is not a case
          judged++;
          if (blocked6(v)) blockedSeen++;
          expect(parseIPv6(text), text).toBe(v);
          expect(classifyAddress(text).ok, text).toBe(!blocked6(v));
          // Zone ids and stray characters turn a literal into something that is refused.
          expect(classifyAddress(`${text}%eth0`).ok).toBe(false);
          expect(classifyAddress(` ${text}`).ok).toBe(false);
          expect(classifyAddress(`${text}\n`).ok).toBe(false);
        },
      ),
      params("egress/v6", 2000),
    );
    // Both outcomes were really judged, so the property is not passing on skipped cases.
    expect(judged).toBeGreaterThan(1000);
    expect(blockedSeen).toBeGreaterThan(300);
    expect(judged - blockedSeen).toBeGreaterThan(300);
  });

  it("no string that is not a plain IP literal is ever accepted, and nothing throws", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ unit: "binary", maxLength: 60 }),
          fc.constantFrom(
            "127.1",
            "0x7f.1",
            "2130706433",
            "0177.0.0.1",
            "[::1]",
            "::1%lo",
            "1.2.3",
            "1.2.3.4.",
            "01.2.3.4",
            "1.2.3.256",
            "::ffff:1.2.3",
            "８.８.８.８",
            "localhost",
            "",
          ),
        ),
        (s) => {
          const v = classifyAddress(s);
          if (v.ok) expect([4, 6]).toContain(isIP(s));
          if (v.ok && isIP(s) === 4)
            expect(blocked4(s.split(".").reduce((x, o) => x * 256 + Number(o), 0))).toBe(false);
        },
      ),
      params("egress/garbage", 1500),
    );
  });
});

// ------------------------------------------------------------------ URLs through the broker

const ALLOWED = ["api.example.com", "*.example.org"];
const PUBLIC = ["93.184.216.34", "8.8.8.8", "2606:2800:220:1:248:1893:25c8:1946"];
const PRIVATE = [
  "127.0.0.1",
  "10.1.2.3",
  "169.254.169.254",
  "192.168.0.9",
  "100.64.0.1",
  "::1",
  "fe80::1",
  "::ffff:127.0.0.1",
  "fd00::5",
  "0.0.0.0",
];

function net(env: Env) {
  const reached = () => env.transport.requests;
  const fetchUrl = async (url: string, hosts = ALLOWED) => {
    const { token } = await env.issue([grant("net.fetch", ["read"], { hosts })]);
    return env.core.egress.fetch(
      { method: "GET", headers: {}, timeoutMs: 5000, url } as never,
      token,
    );
  };
  return { reached, fetchUrl };
}

/** Whatever happened, a request that reached the transport went to an allowed name at a public address. */
function expectSafe(env: Env, hosts = ALLOWED): void {
  for (const r of env.transport.requests) {
    expect(hostAllowed(hosts, r.url.hostname), `host ${r.url.hostname}`).toBe(true);
    expect(classifyAddress(r.address).ok, `address ${r.address}`).toBe(true);
  }
}

const spellings4 = (n: number): fc.Arbitrary<string> => {
  const o = [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const dec = (x: number) => String(x);
  const oct = (x: number) => (x === 0 ? "0" : `0${x.toString(8)}`);
  const hex = (x: number) => `0x${x.toString(16)}`;
  const per = (f: (x: number) => string) => o.map(f).join(".");
  return fc.oneof(
    fc.constant(per(dec)),
    fc.constant(per(oct)),
    fc.constant(per(hex)),
    fc.constant(per(hex).toUpperCase().replaceAll("0X", "0X")),
    fc.constant(`${per(dec)}.`),
    fc.constant(String(n)),
    fc.constant(`0x${n.toString(16)}`),
    fc.constant(`${o[0]}.${(o[1] as number) * 65536 + (o[2] as number) * 256 + (o[3] as number)}`),
    fc.constant(`${o[0]}.${o[1]}.${(o[2] as number) * 256 + (o[3] as number)}`),
    fc.constant(
      `${oct(o[0] as number)}.${hex(o[1] as number)}.${dec(o[2] as number)}.${oct(o[3] as number)}`,
    ),
    fc.constant(per(dec).replaceAll(".", "。")), // ideographic full stop: URLs map it to a dot
    fc.constant(
      [...per(dec)]
        .map((c) => (/\d/.test(c) ? String.fromCharCode(c.charCodeAt(0) + 0xfee0) : c))
        .join(""),
    ), // full-width digits
    fc.constant(`[::ffff:${dotted(n)}]`),
    fc.constant(`[::ffff:${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}]`),
    fc.constant(`[0:0:0:0:0:ffff:${dotted(n)}]`),
  );
};

describe("fuzz: no spelling of a private address reaches the network", () => {
  it("a private address in any notation is stopped by the address check, even when the grant names the host", async () => {
    let reachedTheCheck = 0;
    let unparseable = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(inBlock4, blockEdge4.filter(blocked4)).chain((n) => spellings4(n)),
        fc.constantFrom("http", "https"),
        async (host, scheme) => {
          const url = `${scheme}://${host}/`;
          let named: string;
          try {
            named = new URL(url).hostname;
          } catch {
            unparseable++; // the URL parser itself refuses it, so nothing can be sent
            const env = makeEnv();
            await expect(net(env).fetchUrl(url)).rejects.toBeInstanceOf(VaultdError);
            expect(env.transport.requests).toHaveLength(0);
            return;
          }
          // The operator (wrongly) allowed the very host the URL names: only the address check
          // stands in the way.
          const env = makeEnv();
          await expect(
            within(3_000, "fetch", net(env).fetchUrl(url, [named])),
            url,
          ).rejects.toBeInstanceOf(VaultdError);
          expect(env.transport.requests, url).toHaveLength(0);
          const why = env.audit.byAction("egress.denied").map((d) => String(d.data.reason));
          expect(
            why.some((r) => r.startsWith("address not allowed")),
            `${url} -> ${named}: ${why.join()}`,
          ).toBe(true);
          reachedTheCheck++;
        },
      ),
      params("egress/notations", 300, 5),
    );
    expect(reachedTheCheck).toBeGreaterThan(200);
    expect(unparseable).toBeLessThan(100);
  });

  it("decorated with userinfo, ports, paths and fragments, a private address still gets nowhere", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(inBlock4, blockEdge4.filter(blocked4)).chain((n) => spellings4(n)),
        fc.constantFrom("http", "https"),
        fc.constantFrom(
          "",
          "u@",
          "u:p@",
          "api.example.com@",
          "api.example.com:80@",
          "x.example.org@",
          "@",
        ),
        fc.constantFrom("", ":80", ":443", ":8080", ":22", ":0", ":65536", ":99999", ":"),
        fc.constantFrom("", "/", "/x?q=1", "#api.example.com", "/%2e%2e/", "\\api.example.com"),
        async (host, scheme, userinfo, port, path) => {
          const url = `${scheme}://${userinfo}${host}${port}${path}`;
          let named: string | undefined;
          try {
            named = new URL(url).hostname;
          } catch {
            named = undefined;
          }
          for (const hosts of named ? [ALLOWED, [named]] : [ALLOWED]) {
            const env = makeEnv();
            try {
              await within(3_000, "fetch", net(env).fetchUrl(url, hosts));
            } catch (e) {
              expect(e, `${url}: ${String(e).slice(0, 80)}`).toBeInstanceOf(VaultdError);
            }
            expect(env.transport.requests, `${url} with hosts ${hosts.join()}`).toHaveLength(0);
          }
        },
      ),
      params("egress/urls-v4", 250, 5),
    );
  });

  it("names that resolve to private addresses, alone or mixed with public ones, are refused whole", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...PUBLIC, ...PRIVATE), { minLength: 1, maxLength: 4 }),
        fc.constantFrom("a.example.org", "deep.sub.example.org", "api.example.com"),
        async (answers, name) => {
          const env = makeEnv();
          env.dns.set(name, answers);
          const { fetchUrl } = net(env);
          let ok = true;
          try {
            await within(3_000, "fetch", fetchUrl(`https://${name}/`));
          } catch (e) {
            ok = false;
            expect(e).toBeInstanceOf(VaultdError);
          }
          // Reached only when every answer is public, and then at one of the answers.
          const allPublic = answers.every((a) => classifyAddress(a).ok);
          expect(ok).toBe(allPublic);
          expect(env.transport.requests.length).toBe(allPublic ? 1 : 0);
          for (const r of env.transport.requests) expect(answers).toContain(r.address);
          expectSafe(env);
        },
      ),
      params("egress/dns", 150, 5),
    );
  });

  it("a redirect to any odd URL is judged again, hop by hop", async () => {
    const targets = [
      "http://127.0.0.1/",
      "http://127.1/",
      "http://2130706433/",
      "http://0x7f.0.0.1/",
      "http://[::1]/",
      "http://[::ffff:7f00:1]/",
      "http://169.254.169.254/latest/meta-data/",
      "http://metadata.google.internal/",
      "http://localhost/",
      "http://localhost./",
      "http://user@127.0.0.1/",
      "http://api.example.com@127.0.0.1/",
      "http://10.0.0.1:8080/",
      "http://example.org.evil.test/",
      "ftp://api.example.com/",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "//127.0.0.1/",
      "/\\127.0.0.1/",
      "http://[::1",
      "http://exa mple.org/",
    ];
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...targets),
        fc.constantFrom(301, 302, 307, 308),
        async (loc, status) => {
          const env = makeEnv();
          env.transport.handler = () => reply(status, "", { location: loc });
          const { fetchUrl } = net(env);
          try {
            await within(3_000, "fetch", fetchUrl("https://api.example.com/start"));
          } catch (e) {
            expect(e).toBeInstanceOf(VaultdError);
          }
          // The first hop (to the allowed name) may have happened; no later hop reached anything else.
          expect(env.transport.requests.length).toBeLessThanOrEqual(1);
          expectSafe(env);
        },
      ),
      params("egress/redirects", 80, 5),
    );
  });

  it("arbitrary strings as the URL: a typed refusal or a safe request, never another error or a hang", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.string({ unit: "binary", maxLength: 120 }),
          fc.webUrl({ withQueryParameters: true, withFragments: true }),
          fc.constantFrom(
            "",
            " ",
            "https://",
            "https:///x",
            "https://api.example.com:99999/",
            "https://api.example.com\\@127.0.0.1/",
            "https://api.example.com%00.evil.test/",
            "https://api.exаmple.com/",
            "https://API.EXAMPLE.COM./",
            "https://api.example.com%2e/",
            "https://xn--pple-43d.example.org/",
          ),
          fc
            .integer({ min: 2_000, max: 70_000 })
            .map((n) => `https://api.example.com/${"a".repeat(n)}`),
        ),
        async (url) => {
          const env = makeEnv();
          const { fetchUrl } = net(env);
          try {
            await within(3_000, "fetch", fetchUrl(url));
          } catch (e) {
            expect(e, `${url.slice(0, 60)}: ${String(e).slice(0, 80)}`).toBeInstanceOf(VaultdError);
          }
          expectSafe(env);
        },
      ),
      params("egress/strings", 250, 5),
    );
  });
});
