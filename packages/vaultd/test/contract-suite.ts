/**
 * The port contract: one suite, run against the in-process API and against the socket
 * (HV-026). Whatever a caller can observe through the five ports and the console API must be
 * the same on both sides: results, error codes, audit entries, and what is refused.
 */
import { CLEAN_TAINT, hashArgs, type CapabilityClaims, type Grant } from "@hades/schemas";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { receiptCoverage, VaultdError } from "../src/index";
import type { Harness } from "./harness";
import { grant, HANDLE, SECRET, stepUp } from "./helpers";

const PAY = { id: "c1", tool: "pay.send", args: { to: "acme", amount: "100" } };
const WEB = "web:api.example.com";

export function runContract(make: () => Promise<Harness>): void {
  let h: Harness;
  beforeEach(async () => {
    h = await make();
  });
  afterEach(async () => {
    await h.close();
  });

  const issue = (
    grants: Grant[],
    o: { runId?: string; layers?: Grant[][]; taint?: typeof CLEAN_TAINT } = {},
  ): Promise<{ token: string; claims: CapabilityClaims }> =>
    h.ports.tokens.issue({
      runId: o.runId ?? "run_1",
      employeeId: "emp_1",
      layers: o.layers ?? [grants],
      taint: o.taint ?? CLEAN_TAINT,
      ttlSeconds: 600,
    });

  describe("audit", () => {
    it("appends namespaced entries on the hash chain, and cannot pose as vaultd", async () => {
      const a = await h.ports.audit.append({
        actor: "agent-1",
        action: "run.started",
        subject: "run_1",
        data: { n: 1, nested: { ok: true } },
      });
      expect(a).toMatchObject({
        actor: "runtime:agent-1",
        action: "runtime.run.started",
        subject: "run_1",
        data: { n: 1, nested: { ok: true } },
      });
      const b = await h.ports.audit.append({ actor: "agent-1", action: "gateway.allow" });
      expect(b.action).toBe("runtime.gateway.allow");
      expect(b.seq).toBe(a.seq + 1);
      expect(b.prevHash).toBe(a.hash);
      expect(h.env.audit.byAction("gateway.allow")).toHaveLength(0);
    });

    it.each([
      ["empty actor", { actor: "", action: "x" }],
      ["upper-case action", { actor: "a", action: "Run.Started" }],
      ["spaces in action", { actor: "a", action: "run started" }],
      ["unknown field", { actor: "a", action: "x", extra: 1 }],
      ["control characters in subject", { actor: "a", action: "x", subject: "a\nb" }],
      ["non-object data", { actor: "a", action: "x", data: [1, 2] }],
      ["oversized data", { actor: "a", action: "x", data: { blob: "z".repeat(70_000) } }],
    ])("refuses %s", async (_name, entry) => {
      const before = h.env.audit.entries.length;
      await expect(h.ports.audit.append(entry as never)).rejects.toMatchObject({
        code: "bad-request",
      });
      expect(h.env.audit.entries.length).toBe(before);
    });
  });

  describe("tokens", () => {
    it("issues the intersection of the layers, and nothing wider", async () => {
      const { claims } = await issue([], {
        layers: [
          [
            grant("fs.read", ["read", "write-local"], { roots: ["/a", "/b"] }),
            grant("net.fetch", ["read"], { hosts: ["api.example.com"] }),
          ],
          [grant("fs.*", ["read"], { roots: ["/a"] })],
        ],
      });
      expect(claims.grants).toHaveLength(1);
      expect(claims.grants[0]).toMatchObject({
        tool: "fs.read",
        classes: ["read"],
        constraints: { roots: ["/a"] },
      });
      expect(claims.sub).toBe("run_1");
    });

    it("refuses bad requests with a token error and no token", async () => {
      for (const bad of [
        {},
        { runId: "r", employeeId: "e", layers: [], taint: CLEAN_TAINT, ttlSeconds: 60 },
        { runId: "r", employeeId: "e", layers: [[]], taint: CLEAN_TAINT, ttlSeconds: -1 },
        { runId: "r", employeeId: "e", layers: [[]], taint: CLEAN_TAINT, ttlSeconds: 60, x: 1 },
      ]) {
        await expect(h.ports.tokens.issue(bad as never)).rejects.toMatchObject({ code: "token" });
      }
      expect(h.env.audit.byAction("token.issued")).toHaveLength(0);
    });

    it("a revoked token is refused everywhere, and only that token", async () => {
      const a = await issue([grant("fs.read", ["read"])], { runId: "run_a" });
      const b = await issue([grant("fs.read", ["read"])], { runId: "run_b" });
      await h.ports.tokens.revoke(a.claims.jti);
      const call = { id: "c", tool: "fs.read", args: { path: "/a" } };
      expect(await h.ports.gateway.authorize(call, a.token)).toMatchObject({ status: "deny" });
      expect(await h.ports.gateway.authorize(call, b.token)).toMatchObject({ status: "allow" });
      await expect(h.ports.tokens.revoke("not a jti!")).rejects.toMatchObject({ code: "token" });
    });
  });

  describe("gateway", () => {
    it("allows what is granted, with the constraints to enforce, and audits it", async () => {
      const { token } = await issue([grant("fs.read", ["read"], { roots: ["/work"] })]);
      const d = await h.ports.gateway.authorize(
        { id: "c", tool: "fs.read", args: { path: "/work/a" } },
        token,
      );
      expect(d).toEqual({ status: "allow", constraints: { roots: ["/work"] } });
      expect(h.env.audit.last("gateway.allow")?.data).toMatchObject({
        tool: "fs.read",
        class: "read",
        mode: "authorize",
      });
    });

    it("denies with a reason, and audits every denial, including malformed calls and bad tokens", async () => {
      const { token } = await issue([grant("fs.read", ["read"])]);
      const d = await h.ports.gateway.authorize({ id: "c", tool: "fs.write", args: {} }, token);
      expect(d).toMatchObject({ status: "deny" });
      expect((d as { reason: string }).reason).toMatch(/not granted/);
      // A call with no tool name reaches the gateway, which refuses and records it.
      const malformed = await h.ports.gateway.invoke({ id: "c" } as never, token);
      expect(malformed).toMatchObject({ status: "denied" });
      const bad = await h.ports.gateway.authorize(
        { id: "c", tool: "fs.read", args: {} },
        "not-a-token",
      );
      expect(bad).toMatchObject({ status: "deny" });
      const denies = h.env.audit.byAction("gateway.deny");
      expect(denies.map((e) => e.data.code)).toEqual(["tool-not-granted", "invalid-call", "token"]);
    });

    it("a reserved call waits for a card; a human approves in the console; the receipt works once", async () => {
      const { token } = await issue([grant("pay.send", ["money"])]);
      const need = await h.ports.gateway.authorize(PAY, token);
      expect(need.status).toBe("needs-approval");
      const cardId = (need as { cardId: string }).cardId;

      const card = await h.ports.approvals.get(cardId);
      expect(card).toMatchObject({
        status: "pending",
        tool: "pay.send",
        actionClass: "money",
        requestedBy: "run_1",
      });
      expect(await h.ports.approvals.list({ status: "pending" })).toHaveLength(1);

      // The runtime has nothing to decide with; the console needs a presence proof.
      await expect(
        h.console.decide(cardId, { decision: "approve", by: "alice" }),
      ).rejects.toMatchObject({ code: "step-up" });
      await expect(
        h.console.decide(cardId, {
          decision: "approve",
          by: "alice",
          stepUp: { method: "passphrase", passphrase: "wrong" },
        }),
      ).rejects.toMatchObject({ code: "step-up" });
      expect((await h.ports.approvals.get(cardId))?.status).toBe("pending");
      const approved = await h.console.decide(cardId, {
        decision: "approve",
        by: "alice",
        stepUp,
      });
      expect(approved).toMatchObject({ status: "approved", decidedBy: "alice" });

      // Different arguments: refused, and the card is still good for the right ones.
      const wrong = await h.ports.gateway.authorize(
        { ...PAY, args: { to: "acme", amount: "999" }, approvalCardId: cardId },
        token,
      );
      expect(wrong).toMatchObject({ status: "deny" });
      const ok = await h.ports.gateway.authorize({ ...PAY, approvalCardId: cardId }, token);
      expect(ok.status).toBe("allow");
      expect(typeof (ok as { receiptId?: string }).receiptId).toBe("string");
      const again = await h.ports.gateway.authorize({ ...PAY, approvalCardId: cardId }, token);
      expect(again).toMatchObject({ status: "deny" });
      expect((await h.ports.approvals.get(cardId))?.status).toBe("consumed");
      expect(receiptCoverage(h.env.audit.entries).ok).toBe(true);
      expect(h.env.audit.byAction("receipt.consumed")).toHaveLength(1);
    });

    it("invoke runs a vault-side tool; its output taints the run and a tainted run loses reserved classes", async () => {
      const { token, claims } = await issue([
        grant("net.fetch", ["read", "write-external"], { hosts: ["api.example.com"] }),
        grant("pay.send", ["money"]),
      ]);
      const out = await h.ports.gateway.invoke(
        {
          id: "f",
          tool: "net.fetch",
          args: { method: "GET", url: "https://api.example.com/x" },
        },
        token,
      );
      expect(out.status).toBe("ok");
      if (out.status !== "ok") return;
      expect(JSON.parse(out.content)).toMatchObject({ status: 200, body: "ok" });
      expect(out.taint).toEqual({ tainted: true, sources: [WEB] });
      expect((await h.env.core.taint.get(claims.sub)).tainted).toBe(true);
      const d = await h.ports.gateway.authorize(PAY, token);
      expect(d).toMatchObject({ status: "deny" });
      expect((d as { reason: string }).reason).toMatch(/tainted/);

      // Only a human clears it, with proof.
      await expect(h.console.clearTaint(claims.sub, "alice", undefined)).rejects.toMatchObject({
        code: "step-up",
      });
      await h.console.clearTaint(claims.sub, "alice", stepUp);
      expect((await h.ports.gateway.authorize(PAY, token)).status).toBe("needs-approval");
    });

    it("report is audited and can only raise taint", async () => {
      const { token, claims } = await issue([grant("fs.read", ["read"])]);
      const call = { id: "c", tool: "fs.read", args: { path: "/a" } };
      await h.ports.gateway.report(call, token, { ok: true, summary: "read 3 lines" });
      expect(h.env.audit.last("gateway.report")?.data).toMatchObject({
        tool: "fs.read",
        ok: true,
        summary: "read 3 lines",
      });
      expect((await h.env.core.taint.get(claims.sub)).tainted).toBe(false);
      await h.ports.gateway.report(call, token, {
        ok: true,
        summary: "from a web page",
        taint: { tainted: true, sources: ["web:x.example"] },
      });
      await h.ports.gateway.report(call, token, { ok: true, summary: "clean", taint: CLEAN_TAINT });
      expect((await h.env.core.taint.get(claims.sub)).sources).toEqual(["web:x.example"]);
    });
  });

  describe("egress", () => {
    it("fetches through the gateway policy, tainted, and never shows the credential", async () => {
      const { token } = await issue([
        grant("net.fetch", ["read", "write-external"], { hosts: ["api.example.com"] }),
      ]);
      const seen: string[] = [];
      const get = await h.ports.egress.fetch(
        {
          method: "GET",
          url: "https://api.example.com/v1/me",
          headers: {},
          timeoutMs: 5000,
          auth: { handle: HANDLE, scheme: "bearer" },
        },
        token,
      );
      seen.push(JSON.stringify(get));
      expect(get).toMatchObject({ status: 200, body: "ok", taint: { tainted: true } });
      // The last hop carried the credential; nothing the runtime saw did.
      expect(h.env.transport.requests[0]!.headers.authorization).toBe(`Bearer ${SECRET}`);
      // A write needs and gets a policy receipt inside vaultd.
      const post = await h.ports.egress.fetch(
        {
          method: "POST",
          url: "https://api.example.com/v1/notes",
          headers: {},
          body: "{}",
          timeoutMs: 5000,
        },
        token,
      );
      seen.push(JSON.stringify(post));
      expect(h.env.audit.byAction("receipt.consumed")).toHaveLength(1);
      expect(receiptCoverage(h.env.audit.entries).ok).toBe(true);
      for (const s of [...seen, h.env.audit.dump(), JSON.stringify(token)]) {
        expect(s).not.toContain(SECRET);
      }
    });

    it("refuses hosts outside the grant and private addresses, with an egress error", async () => {
      const { token } = await issue([
        grant("net.fetch", ["read"], { hosts: ["api.example.com", "127.0.0.1"] }),
      ]);
      const base = { method: "GET", headers: {}, timeoutMs: 5000 } as const;
      for (const url of [
        "https://evil.example.net/",
        "http://127.0.0.1/",
        "ftp://api.example.com/",
      ]) {
        const e = await h.ports.egress.fetch({ ...base, url }, token).catch((x: unknown) => x);
        expect(e).toBeInstanceOf(VaultdError);
        expect((e as VaultdError).code).toBe("egress");
      }
      expect(h.env.transport.requests).toEqual([]);
    });
  });

  describe("approvals", () => {
    const note = (extra: Record<string, unknown> = {}) => ({
      kind: "charter" as const,
      title: "Hire a researcher",
      summary: "Charter for the research team",
      facts: { team: "research" },
      requestedBy: "emp_1",
      requires: { stepUp: false, secondApprover: false },
      expiresAt: new Date(h.env.clock.now().getTime() + 60_000).toISOString(),
      ...extra,
    });

    it("request, get, list and wait, until the console decides", async () => {
      const card = await h.ports.approvals.request(note());
      expect(card).toMatchObject({ status: "pending", title: "Hire a researcher" });
      expect(await h.ports.approvals.get(card.id)).toEqual(card);
      expect(await h.ports.approvals.get("card_missing")).toBeUndefined();
      expect((await h.ports.approvals.list()).map((c) => c.id)).toEqual([card.id]);
      expect(await h.ports.approvals.list({ status: "approved" })).toEqual([]);

      const waiting = h.ports.approvals.wait(card.id);
      const decided = await h.console.decide(card.id, { decision: "approve", by: "alice", stepUp });
      expect(decided.status).toBe("approved");
      expect(await waiting).toMatchObject({ id: card.id, status: "approved", decidedBy: "alice" });
      // A card that is already decided answers at once.
      expect((await h.ports.approvals.wait(card.id)).status).toBe("approved");
    });

    it("the runtime cannot create a tool card, weaken a requirement or decide anything", async () => {
      for (const bad of [
        note({ kind: "reserved-action" }),
        note({ tool: "git", argsHash: "a".repeat(64), actionClass: "money" }),
        note({ tool: "org.charter.confirm" }), // a binding is a name and a hash
        { ...note(), requires: undefined },
        { title: "no other fields" },
      ]) {
        await expect(h.ports.approvals.request(bad as never)).rejects.toBeInstanceOf(VaultdError);
      }
      expect(await h.ports.approvals.list()).toEqual([]);
      const a = h.ports.approvals as unknown as Record<string, unknown>;
      for (const name of ["decide", "clearTaint", "resetKill", "digest"]) {
        expect(a[name]).toBeUndefined();
        expect((h.ports as unknown as Record<string, unknown>)[name]).toBeUndefined();
      }
      await expect(h.ports.approvals.redeem("card_x", "pay.send", {})).rejects.toMatchObject({
        code: "approval",
      });
    });

    it("a decision card keeps its binding over the wire and can never be redeemed", async () => {
      const tool = "org.charter.confirm";
      const argsHash = hashArgs(tool, { charter: "c1" });
      const card = await h.ports.approvals.request(note({ tool, argsHash }));
      expect(card).toMatchObject({ kind: "charter", tool, argsHash });
      expect(await h.ports.approvals.get(card.id)).toEqual(card);
      await h.console.decide(card.id, { decision: "approve", by: "alice", stepUp });
      // The runtime facade has no redeem, and the gateway's own redeem refuses a decision card.
      await expect(
        h.ports.approvals.redeem(card.id, tool, { charter: "c1" }),
      ).rejects.toMatchObject({ code: "approval" });
    });

    it("an unanswered card expires to deny, and a waiter is told", async () => {
      const card = await h.ports.approvals.request(note());
      const waiting = h.ports.approvals.wait(card.id);
      h.env.clock.advance(61_000);
      expect((await h.ports.approvals.get(card.id))?.status).toBe("expired");
      expect((await waiting).status).toBe("expired");
      await expect(
        h.console.decide(card.id, { decision: "approve", by: "alice", stepUp }),
      ).rejects.toMatchObject({ code: "approval" });
    });

    it("a wait can be aborted, and an unknown card is an error", async () => {
      const card = await h.ports.approvals.request(note());
      const ac = new AbortController();
      const waiting = h.ports.approvals.wait(card.id, { signal: ac.signal });
      ac.abort();
      await expect(waiting).rejects.toThrow(/wait aborted/);
      await expect(h.ports.approvals.wait("card_missing")).rejects.toMatchObject({
        code: "approval",
      });
    });

    it("the console sees the digest and the weekly count", async () => {
      await h.ports.approvals.request(note());
      const d = await h.console.digest();
      expect(d.pending).toHaveLength(1);
      expect(d.weekly).toMatchObject({ count: 1, target: 25, overTarget: false });
      expect(d.text).toContain("Hire a researcher");
    });

    it("a denial needs no proof, and the requester cannot decide its own card", async () => {
      const card = await h.ports.approvals.request(note({ requestedBy: "run_9" }));
      await expect(
        h.console.decide(card.id, { decision: "deny", by: "run_9" }),
      ).rejects.toMatchObject({ code: "approval" });
      const denied = await h.console.decide(card.id, { decision: "deny", by: "alice" });
      expect(denied.status).toBe("denied");
    });
  });

  describe("kill switch", () => {
    it("one call stops every door; reset needs step-up; earlier tokens stay dead", async () => {
      const grants = [
        grant("fs.read", ["read"]),
        grant("net.fetch", ["read"], { hosts: ["api.example.com"] }),
      ];
      const { token } = await issue(grants);
      const call = { id: "c", tool: "fs.read", args: { path: "/a" } };
      expect((await h.ports.gateway.authorize(call, token)).status).toBe("allow");

      await h.ports.tokens.killAll("operator pulled the plug");
      expect(await h.console.killState()).toMatchObject({
        killed: true,
        reason: "operator pulled the plug",
      });
      expect(await h.ports.gateway.authorize(call, token)).toMatchObject({ status: "deny" });
      expect(
        await h.ports.gateway.invoke(
          { id: "f", tool: "net.fetch", args: { method: "GET", url: "https://api.example.com/" } },
          token,
        ),
      ).toMatchObject({ status: "denied" });
      await expect(
        h.ports.egress.fetch(
          { method: "GET", url: "https://api.example.com/", headers: {}, timeoutMs: 1000 },
          token,
        ),
      ).rejects.toBeInstanceOf(VaultdError);
      await expect(issue(grants)).rejects.toMatchObject({ code: "killed" });
      expect(h.env.transport.requests).toEqual([]);

      await expect(h.console.resetKill("alice", undefined)).rejects.toMatchObject({
        code: "step-up",
      });
      expect((await h.console.killState()).killed).toBe(true);
      await h.console.resetKill("alice", stepUp);
      expect((await h.console.killState()).killed).toBe(false);

      // The old token does not come back; a new one works.
      expect(await h.ports.gateway.authorize(call, token)).toMatchObject({ status: "deny" });
      const fresh = await issue(grants);
      expect((await h.ports.gateway.authorize(call, fresh.token)).status).toBe("allow");
      expect(h.env.audit.byAction("kill.all")).toHaveLength(1);
      expect(h.env.audit.byAction("kill.reset")).toHaveLength(1);
      expect(h.env.audit.byAction("kill.reset-refused")).toHaveLength(1);
    });
  });
}
