import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import net from "node:net";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DEMO_PASSPHRASE, runDemo } from "../src";
import { learningStep } from "../src/demo-learning";
import { hades, makeHome } from "./helpers";

const demoDirs = (): string[] => readdirSync(tmpdir()).filter((n) => n.startsWith("hades-demo-"));

// The demo makes its throwaway vault under the temp directory. Point this file at a private one, so
// another test file running a demo at the same time (the bundle test does) cannot show up in the listing.
let realTmp: string | undefined;
let privateTmp = "";
beforeAll(() => {
  realTmp = process.env.TMPDIR;
  privateTmp = mkdtempSync(join(tmpdir(), "hades-demo-test-"));
  process.env.TMPDIR = privateTmp;
});
afterAll(() => {
  if (realTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = realTmp;
  rmSync(privateTmp, { recursive: true, force: true });
});

describe("hades demo", () => {
  it("runs a company end to end, offline, in under 20 seconds, and deletes its vault", async () => {
    const before = demoDirs();
    // Record every socket the demo opens. A unix socket connect carries a `path`; a network
    // connect carries a host and port and no path.
    const real = net.Socket.prototype.connect;
    const seen: { path?: unknown; host?: unknown; port?: unknown }[] = [];
    net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
      // Node passes either the options or an already normalised [options, callback] pair.
      const first = Array.isArray(args[0]) ? args[0][0] : args[0];
      seen.push(typeof first === "object" && first !== null ? first : { port: first });
      return (real as (...a: unknown[]) => net.Socket).apply(this, args);
    } as never;
    const t0 = Date.now();
    const lines: string[] = [];
    let r;
    try {
      r = await runDemo({ emit: (l) => lines.push(l) });
    } finally {
      net.Socket.prototype.connect = real;
    }
    expect(Date.now() - t0).toBeLessThan(20_000);

    // the story
    expect(r.charterStatus).toBe("signed-off");
    expect(r.signedOff).toBe(true);
    expect(r.tickets.length).toBeGreaterThan(0);
    expect(r.tickets.every((t) => t.status === "done")).toBe(true);
    expect(r.team[0]?.members.map((m) => m.role)).toEqual(
      expect.arrayContaining(["project-manager", "implementer", "reviewer"]),
    );
    // one reserved action stopped on a card and was approved by a person, with a presence check
    expect(r.reservedCards).toHaveLength(1);
    expect(r.reservedCards[0]).toMatchObject({ status: "approved", decidedBy: "ceo" });
    expect(r.reservedCards[0]?.title).toMatch(/Deploy demo-build-1 to staging/);
    expect(r.refusedProofs).toBe(1);
    // the runs left a trace and a candidate lesson, and the log is intact
    expect(r.runs).toBe(7);
    expect(r.toolCalls).toBe(1);
    expect(r.lessons).toHaveLength(1);
    expect(r.auditChainOk).toBe(true);
    expect(r.auditEntries).toBeGreaterThan(20);
    expect(r.receiptCoverageOk).toBe(true);

    // what it says
    const text = lines.join("\n");
    expect(lines).toEqual(r.transcript);
    for (const phrase of [
      "No API key, no network",
      "scripted",
      "Charter",
      "formed team",
      "stops on a card",
      "Signed off.",
      "candidate lesson",
      "chain verified",
    ]) {
      expect(text).toContain(phrase);
    }
    expect(text).not.toContain(DEMO_PASSPHRASE);

    // offline: on Unix every connection was to a unix socket path; on Windows (no Unix sockets)
    // the demo uses loopback TCP, so every connection must be to 127.0.0.1.
    expect(seen.length).toBeGreaterThan(0);
    const unix = process.platform !== "win32";
    for (const target of seen) {
      if (unix) expect(typeof target.path, JSON.stringify(target)).toBe("string");
      else expect(target.host, JSON.stringify(target)).toBe("127.0.0.1");
    }
    // and the throwaway vault is gone
    expect(demoDirs()).toEqual(before);
  });

  it("shows a trace, a lesson, a candidate skill in quarantine and its evaluation, offline, and the README quotes it", async () => {
    const before = demoDirs();
    const real = net.Socket.prototype.connect;
    const seen: { path?: unknown; host?: unknown }[] = [];
    net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
      const first = Array.isArray(args[0]) ? args[0][0] : args[0];
      seen.push(typeof first === "object" && first !== null ? first : { path: undefined });
      return (real as (...a: unknown[]) => net.Socket).apply(this, args);
    } as never;
    const t0 = Date.now();
    let r;
    try {
      r = await runDemo({ extend: learningStep });
    } finally {
      net.Socket.prototype.connect = real;
    }
    expect(Date.now() - t0).toBeLessThan(20_000);
    // Windows has no Unix sockets, so the demo uses loopback TCP there; elsewhere it must stay
    // on private socket paths.
    const unix = process.platform !== "win32";
    for (const target of seen) {
      if (unix) expect(typeof target.path, JSON.stringify(target)).toBe("string");
      else expect(target.host, JSON.stringify(target)).toBe("127.0.0.1");
    }
    expect(demoDirs()).toEqual(before);

    const l = r.extension?.learning as {
      traces: number;
      lessons: unknown[];
      candidate: unknown;
      evaluation: { verdict: string; judgeFamily: string; executorFamily: string };
      spotChecksPending: number;
      deliveryTraceSteps: string[];
    };
    expect(l.traces).toBe(7);
    expect(l.lessons).toEqual([
      expect.objectContaining({ status: "accepted", text: expect.stringContaining("formatter") }),
    ]);
    expect(l.candidate).toMatchObject({
      level: "quarantine",
      status: "passed",
      grants: 0,
      sources: 3,
      employees: 3,
    });
    expect(l.evaluation).toMatchObject({
      verdict: "passed",
      heldOut: { passed: 10, total: 10 },
      injection: { passed: 8, total: 8 },
    });
    expect(l.evaluation.judgeFamily).not.toBe(l.evaluation.executorFamily);
    expect(l.spotChecksPending).toBe(1);
    // the delivery run's trace shows the gateway tool and the card it waited on
    expect(l.deliveryTraceSteps).toContain("tool deploy.staging");
    expect(l.deliveryTraceSteps).toContain("approval");

    // the README's excerpt is the real output (ids aside), so it can be pasted and cannot drift
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const marker = "<!-- demo-transcript -->";
    const afterMarker = readme.slice(readme.indexOf(marker));
    const open = afterMarker.indexOf("\u0060\u0060\u0060");
    const close = afterMarker.indexOf("\u0060\u0060\u0060", open + 3);
    const block = afterMarker.slice(open + 3, close).trim();
    expect(block.split("\n").length).toBeGreaterThan(8);
    for (const line of block.split("\n")) expect(r.transcript, line).toContain(line);
    expect(r.transcript.join("\n")).not.toContain(DEMO_PASSPHRASE);
  });

  it("hands the live world to an extension after sign-off, then still cleans up", async () => {
    const before = demoDirs();
    let sawSigned = false;
    await runDemo({
      extend: async (w) => {
        sawSigned = w.company.store.charters.require(w.charter.id).status === "signed-off";
        expect(w.lessons).toHaveLength(1);
        expect(w.events.ofType("run-end")).toHaveLength(7);
        w.emit("an extension step");
      },
    }).then((r) => expect(r.transcript).toContain("an extension step"));
    expect(sawSigned).toBe(true);
    expect(demoDirs()).toEqual(before);
  });

  it("deletes the vault even when an extension fails", async () => {
    const before = demoDirs();
    await expect(
      runDemo({
        extend: async () => {
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("boom");
    expect(demoDirs()).toEqual(before);
  });

  it("prints the transcript as it goes, or one JSON document with --json, and needs no init", async () => {
    const h = makeHome();
    try {
      const human = await hades(h.home, ["demo"]);
      expect(human.code).toBe(0);
      expect(human.out).toContain("Signed off.");
      expect(human.out.endsWith("\n")).toBe(true);
      const json = await hades(h.home, ["demo", "--json"]);
      expect(json.code).toBe(0);
      expect(json.out.trim().split("\n")).toHaveLength(1);
      const doc = json.json();
      expect(doc).toMatchObject({ ok: true, exit: 0, command: "demo" });
      expect(doc.result).toMatchObject({ signedOff: true, auditChainOk: true });
    } finally {
      h.cleanup();
    }
  });
});
