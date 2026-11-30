import { describe } from "vitest";
import { runContract } from "./contract-suite";
import { makeHarness, type HarnessKind } from "./harness";

/**
 * HV-026: the same contract tests run in process, over a Unix domain socket and over loopback
 * TCP with a bearer secret.
 */
const KINDS: Array<[string, HarnessKind]> = [
  ["in process", "in-process"],
  ["over a Unix domain socket", "unix"],
  ["over loopback TCP with a bearer secret", "tcp"],
];

for (const [name, kind] of KINDS) {
  describe(`port contract, ${name}`, () => runContract(() => makeHarness(kind)));
}
