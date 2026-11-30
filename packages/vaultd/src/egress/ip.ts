/**
 * Address classification for SSRF protection. Only globally routable unicast addresses are
 * allowed; everything else (loopback, private, link-local incl. cloud metadata, CGNAT,
 * multicast, unspecified, documentation, benchmarking, reserved, and their IPv6 equivalents) is
 * refused. IPv6 forms that embed an IPv4 address (mapped, compatible, NAT64, 6to4, Teredo) are
 * refused outright rather than unwrapped, except IPv4-mapped, which is unwrapped and checked.
 */
import { isIP } from "node:net";

type Cidr4 = [number, number];
type Cidr6 = [bigint, number];

const v4 = (s: string): number => {
  const p = s.split(".").map(Number);
  return (
    (((p[0] as number) << 24) |
      ((p[1] as number) << 16) |
      ((p[2] as number) << 8) |
      (p[3] as number)) >>>
    0
  );
};

const BLOCKED_V4: Array<[string, number, string]> = [
  ["0.0.0.0", 8, "unspecified"],
  ["10.0.0.0", 8, "private"],
  ["100.64.0.0", 10, "cgnat"],
  ["127.0.0.0", 8, "loopback"],
  ["169.254.0.0", 16, "link-local"],
  ["172.16.0.0", 12, "private"],
  ["192.0.0.0", 24, "reserved"],
  ["192.0.2.0", 24, "documentation"],
  ["192.88.99.0", 24, "reserved"],
  ["192.168.0.0", 16, "private"],
  ["198.18.0.0", 15, "benchmarking"],
  ["198.51.100.0", 24, "documentation"],
  ["203.0.113.0", 24, "documentation"],
  ["224.0.0.0", 4, "multicast"],
  ["240.0.0.0", 4, "reserved"],
];
const V4: Array<[Cidr4, string]> = BLOCKED_V4.map(([a, n, why]) => [[v4(a), n], why]);

/** Parse an IPv6 address (no zone id) to a 128-bit bigint; undefined if invalid. */
export function parseIPv6(addr: string): bigint | undefined {
  if (isIP(addr) !== 6 || addr.includes("%")) return undefined;
  let s = addr.toLowerCase();
  // Trailing dotted quad.
  const dq = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dq) {
    const n = v4(dq[2] as string);
    s = `${dq[1]}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail] = s.split("::") as [string, string | undefined];
  const h = head ? head.split(":") : [];
  const t = tail !== undefined && tail !== "" ? tail.split(":") : [];
  const fill = s.includes("::") ? 8 - h.length - t.length : 0;
  const groups = [...h, ...Array<string>(fill).fill("0"), ...t];
  if (groups.length !== 8) return undefined;
  let out = 0n;
  for (const g of groups) out = (out << 16n) | BigInt(parseInt(g || "0", 16));
  return out;
}

const v6 = (s: string): bigint => parseIPv6(s) as bigint;

const BLOCKED_V6: Array<[string, number, string]> = [
  ["::", 128, "unspecified"],
  ["::1", 128, "loopback"],
  ["::", 96, "ipv4-compatible"],
  ["64:ff9b::", 96, "nat64"],
  ["64:ff9b:1::", 48, "nat64"],
  ["100::", 64, "discard"],
  ["2001::", 23, "reserved"],
  ["2001:db8::", 32, "documentation"],
  ["2002::", 16, "6to4"],
  ["fc00::", 7, "private"],
  ["fe80::", 10, "link-local"],
  ["fec0::", 10, "site-local"],
  ["ff00::", 8, "multicast"],
];
const V6: Array<[Cidr6, string]> = BLOCKED_V6.map(([a, n, why]) => [[v6(a), n], why]);

const MAPPED_PREFIX = v6("::ffff:0:0");
const MASK96 = ((1n << 96n) - 1n) << 32n;

export type AddressVerdict =
  { ok: true; family: 4 | 6; address: string } | { ok: false; reason: string };

/** Classify one literal IP address. Anything not a plain IPv4/IPv6 literal is refused. */
export function classifyAddress(address: string): AddressVerdict {
  const fam = isIP(address);
  if (fam === 4) {
    const n = v4(address);
    for (const [[base, bits], why] of V4) {
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      if ((n & mask) >>> 0 === (base & mask) >>> 0) return { ok: false, reason: why };
    }
    if (n === 0xffffffff) return { ok: false, reason: "broadcast" };
    return { ok: true, family: 4, address };
  }
  if (fam === 6) {
    const n = parseIPv6(address);
    if (n === undefined) return { ok: false, reason: "invalid address" };
    if ((n & MASK96) === MAPPED_PREFIX) {
      const inner = Number(n & 0xffffffffn);
      const dotted = [inner >>> 24, (inner >>> 16) & 255, (inner >>> 8) & 255, inner & 255].join(
        ".",
      );
      const r = classifyAddress(dotted);
      return r.ok
        ? { ok: true, family: 6, address }
        : { ok: false, reason: `ipv4-mapped ${r.reason}` };
    }
    for (const [[base, bits], why] of V6) {
      const shift = BigInt(128 - bits);
      if (n >> shift === base >> shift) return { ok: false, reason: why };
    }
    return { ok: true, family: 6, address };
  }
  return { ok: false, reason: "not an IP address" };
}
