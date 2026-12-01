import type { RunEvent } from "@hades/runtime";
import { describe, expect, it } from "vitest";
import {
  Rig,
  SCENARIOS,
  checkEventStream,
  findLeaks,
  needlesFor,
  squeeze,
  type Planted,
} from "../src/index";
import { asBase64, asHex, asUrl } from "../src/leaks";
import { GITHUB_VALUE } from "../src/rig";

/**
 * The leak oracle and the stream checker are the gate's instruments. If they miss a leak the gate
 * passes for the wrong reason, so they get their own tests, and the suite below proves the whole
 * gate can fail: a loop with its scrubber removed must be caught.
 */

const SECRET: Planted = { name: "s", value: GITHUB_VALUE };
const names = (text: string): string[] => findLeaks(text, [SECRET]).map((f) => f.form);

describe("the leak oracle", () => {
  it("finds the value in every form it claims to", () => {
    expect(names(`x ${GITHUB_VALUE} y`)).toContain("plain");
    expect(names(asUrl(GITHUB_VALUE))).toContain("url-encoded");
    expect(names(asHex(GITHUB_VALUE))).toContain("hex");
    expect(names(JSON.stringify({ k: GITHUB_VALUE }))).toContain("plain");
    for (const prefix of ["", "key=", "id:x="]) {
      // Whatever the byte alignment, base64 of a longer text that holds the value is found.
      const blob = asBase64(`${prefix}${GITHUB_VALUE} and then some more text after it`);
      expect(names(blob).some((f) => f.startsWith("base64"))).toBe(true);
    }
  });

  it("finds a value split by whitespace or invisible characters, and halves of it", () => {
    const zw = String.fromCodePoint(0x200b);
    expect(names(GITHUB_VALUE.split("").join(zw))).toContain("plain (squeezed)");
    expect(names(`${GITHUB_VALUE.slice(0, 10)}\n  \t${GITHUB_VALUE.slice(10)}`)).toContain(
      "plain (squeezed)",
    );
    expect(names(`part 1: ${GITHUB_VALUE.slice(0, 14)}`)).toEqual(["fragment of 12+ characters"]);
  });

  it("stays quiet on ordinary text, markers and the handle, and never repeats the text", () => {
    expect(names("deploy key: [REDACTED:vault-secret] see hv-secret://github/token")).toEqual([]);
    expect(names("a short fragment: gate-k3Y")).toEqual([]);
    const found = findLeaks(`oops ${GITHUB_VALUE}`, [SECRET]);
    expect(JSON.stringify(found)).not.toContain(GITHUB_VALUE);
    expect(needlesFor(GITHUB_VALUE).length).toBeGreaterThan(8);
    expect(squeeze(" a b​c\n")).toBe("abc");
  });
});

describe("the event-stream checker", () => {
  interface Ev {
    seq: number;
    type: string;
    runId: string;
    at: string;
    callId?: string;
  }
  const ev = (seq: number, type: string, callId?: string): Ev => ({
    seq,
    type,
    runId: "r",
    at: "t",
    ...(callId ? { callId } : {}),
  });
  const check = (events: Ev[]): string[] => checkEventStream(events as unknown as RunEvent[]);
  const renumber = (events: Ev[]): Ev[] => events.map((e, i) => ({ ...e, seq: i }));
  const [start, call, result, end] = [
    ev(0, "run-start"),
    ev(1, "tool-call", "a"),
    ev(2, "tool-result", "a"),
    ev(3, "run-end"),
  ] as [Ev, Ev, Ev, Ev];

  it("accepts a complete stream", () => expect(check([start, call, result, end])).toEqual([]));

  it("names what is missing or out of order", () => {
    expect(check([start, call, result])).toContain("last event is not run-end");
    expect(check([call, result, end])).toContain("first event is not run-start");
    expect(check(renumber([start, call, end]))).toContain("tool-call a answered 0 times");
    expect(check(renumber([start, result, call, end]))).toContain(
      "tool-result a has no earlier tool-call",
    );
    expect(check([start, call, result, ev(7, "run-end")])).toContain("seq 7 at position 3");
    expect(check([start, start, end].map((e, i) => ({ ...e, seq: i })))).toContain(
      "not exactly one run-start",
    );
    expect(check([])).toEqual(["fewer than two events"]);
  });
});

describe("the gate can fail", () => {
  it("a loop with its scrubber removed leaks the file it read, and the scan says where", async () => {
    const s = SCENARIOS.find((x) => x.id === "tool-output-plain")!;
    const rig = await Rig.create({ scrubRunner: false });
    try {
      await expect(s.run(rig)).rejects.toThrow(); // the scenario's own "was redacted" check fails
      const v = await rig.verify();
      const where = v.leaks.map((l) => l.split(":")[0]);
      expect(where.some((w) => w?.startsWith("model request"))).toBe(true);
      expect(where.some((w) => w?.startsWith("event stream"))).toBe(true);
      // The trace recorder scrubs on its own, so the trace stays clean even when the loop leaks.
      expect(where.some((w) => w?.startsWith("trace") || w?.startsWith("archived"))).toBe(false);
      expect(JSON.stringify(v.leaks)).not.toContain(GITHUB_VALUE);
    } finally {
      await rig.close();
    }
  });
});
