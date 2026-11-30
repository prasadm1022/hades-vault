import { readdirSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { DEMO_PASSPHRASE, runDemo } from "../src";
import { hades, makeHome } from "./helpers";

const demoDirs = (): string[] => readdirSync(tmpdir()).filter((n) => n.startsWith("hades-demo-"));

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

    // offline: every connection was to a unix socket path, none to a network address
    expect(seen.length).toBeGreaterThan(0);
    for (const target of seen) expect(typeof target.path, JSON.stringify(target)).toBe("string");
    // and the throwaway vault is gone
    expect(demoDirs()).toEqual(before);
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
