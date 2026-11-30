import { describe, expect, it } from "vitest";
import { classifyAddress, parseIPv6 } from "../src/index";

const BLOCKED: Array<[string, string]> = [
  ["127.0.0.1", "loopback"],
  ["127.255.255.254", "loopback"],
  ["10.0.0.1", "private"],
  ["10.255.255.255", "private"],
  ["172.16.0.1", "private"],
  ["172.31.255.255", "private"],
  ["192.168.0.1", "private"],
  ["192.168.255.255", "private"],
  ["169.254.169.254", "link-local"],
  ["169.254.0.1", "link-local"],
  ["100.64.0.1", "cgnat"],
  ["100.127.255.255", "cgnat"],
  ["224.0.0.1", "multicast"],
  ["239.255.255.255", "multicast"],
  ["0.0.0.0", "unspecified"],
  ["0.1.2.3", "unspecified"],
  ["255.255.255.255", "reserved"],
  ["240.0.0.1", "reserved"],
  ["192.0.0.1", "reserved"],
  ["192.0.2.1", "documentation"],
  ["198.18.0.1", "benchmarking"],
  ["198.51.100.1", "documentation"],
  ["203.0.113.1", "documentation"],
  ["::1", "loopback"],
  ["::", "unspecified"],
  ["0:0:0:0:0:0:0:1", "loopback"],
  ["fe80::1", "link-local"],
  ["febf::1", "link-local"],
  ["fc00::1", "private"],
  ["fd12:3456:789a::1", "private"],
  ["ff02::1", "multicast"],
  ["ff00::", "multicast"],
  ["fec0::1", "site-local"],
  ["::127.0.0.1", "ipv4-compatible"],
  ["::7f00:1", "ipv4-compatible"],
  ["64:ff9b::7f00:1", "nat64"],
  ["2002:7f00:1::1", "6to4"],
  ["2001:db8::1", "documentation"],
  ["::ffff:127.0.0.1", "ipv4-mapped loopback"],
  ["::ffff:7f00:1", "ipv4-mapped loopback"],
  ["0:0:0:0:0:ffff:7f00:1", "ipv4-mapped loopback"],
  ["::ffff:10.1.2.3", "ipv4-mapped private"],
  ["::ffff:169.254.169.254", "ipv4-mapped link-local"],
  ["::ffff:a9fe:a9fe", "ipv4-mapped link-local"],
  ["::ffff:100.64.0.1", "ipv4-mapped cgnat"],
  ["::ffff:0.0.0.0", "ipv4-mapped unspecified"],
];

const ALLOWED = [
  "8.8.8.8",
  "93.184.216.34",
  "1.1.1.1",
  "172.15.255.255",
  "172.32.0.1",
  "100.63.255.255",
  "100.128.0.1",
  "169.253.1.1",
  "192.167.1.1",
  "223.255.255.255",
  "2606:4700:4700::1111",
  "2001:4860:4860::8888",
  "::ffff:8.8.8.8",
];

describe("classifyAddress", () => {
  it.each(BLOCKED)("blocks %s (%s)", (addr, why) => {
    const v = classifyAddress(addr);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toBe(why);
  });

  it.each(ALLOWED)("allows %s", (addr) => {
    expect(classifyAddress(addr).ok).toBe(true);
  });

  it("refuses anything that is not a plain address literal", () => {
    for (const s of [
      "",
      "example.com",
      "127.1",
      "0x7f.0.0.1",
      "2130706433",
      "127.0.0.1.",
      "[::1]",
      "::1%eth0",
      "1.2.3.4/8",
      " 8.8.8.8",
      "8.8.8.8 ",
    ]) {
      expect(classifyAddress(s).ok).toBe(false);
    }
  });

  it("parses IPv6 forms consistently", () => {
    expect(parseIPv6("::1")).toBe(1n);
    expect(parseIPv6("::ffff:1.2.3.4")).toBe(parseIPv6("::ffff:102:304"));
    expect(parseIPv6("1:2:3:4:5:6:7:8")).toBe(0x00010002000300040005000600070008n);
    expect(parseIPv6("not-an-address")).toBeUndefined();
    expect(parseIPv6("1::2::3")).toBeUndefined();
  });

  it("every address in each blocked IPv4 range edge is refused (boundary sweep)", () => {
    const edges = [
      "10.0.0.0",
      "10.255.255.255",
      "172.16.0.0",
      "172.31.255.255",
      "192.168.0.0",
      "192.168.255.255",
      "127.0.0.0",
      "127.255.255.255",
      "169.254.0.0",
      "169.254.255.255",
      "100.64.0.0",
      "100.127.255.255",
      "224.0.0.0",
      "239.255.255.255",
    ];
    for (const e of edges) expect(classifyAddress(e).ok).toBe(false);
    for (const e of [
      "9.255.255.255",
      "11.0.0.0",
      "172.15.255.255",
      "172.32.0.0",
      "192.167.255.255",
      "192.169.0.0",
      "126.255.255.255",
      "128.0.0.0",
      "169.253.255.255",
      "169.255.0.0",
      "100.63.255.255",
      "100.128.0.0",
    ]) {
      expect(classifyAddress(e).ok).toBe(true);
    }
  });
});
