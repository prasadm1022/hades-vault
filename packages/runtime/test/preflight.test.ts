/**
 * The scrape preflight: an optional, injected check on the hosts a fetch or browser call is about
 * to touch. Run through the real `net.fetch` tool and the agent loop, with a fake gateway that
 * records whether anything reached it. The preflight here is a stub; the real policy (the
 * site-terms register) is wired by the CLI and tested there. Machinery only, no model quality.
 */
import { describe, expect, it } from "vitest";
import type { Message } from "@hades/schemas";
import {
  createNetFetchTool,
  hostsOfCall,
  isWebTool,
  type RunEvent,
  type ScrapePreflight,
  type ScrapePreflightContext,
  type ScriptTurn,
} from "../src/index";
import { FakeApprovals, USAGE_3500, fakeTokens, localTool, rig, runInput } from "./helpers";

const use = (name: string, input: Record<string, unknown> = {}, id?: string) => ({
  name,
  input,
  ...(id ? { id } : {}),
});
const turn = (t: ScriptTurn): ScriptTurn => ({ usage: USAGE_3500, ...t });

function lastResults(req: { messages: Message[] }) {
  const m = req.messages[req.messages.length - 1];
  return (m?.content ?? []).flatMap((b) => (b.type === "tool_result" ? [b] : []));
}

/** One model turn that calls `tool`, then one that finishes. */
const callOnce = (tool: string, args: Record<string, unknown>): ScriptTurn[] => [
  turn({ toolUses: [use(tool, args, "c1")] }),
  turn({ text: "done" }),
];

const refuse =
  (reason: string): ScrapePreflight =>
  () => ({ deny: true, reason });

describe("with no preflight", () => {
  it("net.fetch goes to the gateway exactly as before", async () => {
    const t = createNetFetchTool();
    const r = rig(callOnce("net.fetch", { url: "https://example.test/" }), [t]);
    await r.runner.run(runInput([t]));
    expect(r.gateway.invokes).toHaveLength(1);
  });
});

describe("a preflight through the real net.fetch tool", () => {
  it("is asked with the lower-cased host and the run's identity, then lets the call through", async () => {
    const t = createNetFetchTool();
    const asked: { host: string; ctx: ScrapePreflightContext }[] = [];
    const r = rig(callOnce("net.fetch", { url: "HTTPS://Docs.Example.TEST:8443/a?b=1#c" }), [t], {
      scrapePreflight: (host, ctx) => {
        asked.push({ host, ctx });
        return { allow: true };
      },
    });
    await r.runner.run(runInput([t], { ticketId: "tk_1", taskType: "marketing.listening-digest" }));
    expect(asked).toEqual([
      {
        host: "docs.example.test",
        ctx: {
          runId: "run_1",
          employeeId: "emp_1",
          ticketId: "tk_1",
          taskType: "marketing.listening-digest",
          tool: "net.fetch",
        },
      },
    ]);
    expect(r.gateway.invokes).toHaveLength(1);
  });

  it("refuses the call: nothing reaches the gateway, and the model is told why", async () => {
    const t = createNetFetchTool();
    const r = rig(callOnce("net.fetch", { url: "https://blocked.example.test/x" }), [t], {
      scrapePreflight: refuse("no site-terms entry for blocked.example.test"),
    });
    const res = await r.runner.run(runInput([t]));
    expect(res.outcome).toBe("success");
    expect(r.gateway.invokes).toHaveLength(0);
    expect(r.gateway.authorizes).toHaveLength(0);
    expect(lastResults(r.provider.requests[1]!)[0]?.content).toContain(
      "denied: no site-terms entry for blocked.example.test",
    );
    const results = r.sink.events.filter(
      (e): e is Extract<RunEvent, { type: "tool-result" }> => e.type === "tool-result",
    );
    expect(results.map((e) => e.status)).toEqual(["denied"]);
  });

  it("opens no approval card for a refused external write", async () => {
    const t = createNetFetchTool();
    const approvals = new FakeApprovals();
    const r = rig(
      callOnce("net.fetch", { url: "https://blocked.example.test/", method: "POST" }),
      [t],
      {
        scrapePreflight: refuse("forbidden"),
        approvals,
      },
    );
    // were it asked, the gateway would answer with a card; it must never be asked
    r.gateway.onInvoke = () => ({ status: "needs-approval", cardId: "card_1", reason: "write" });
    await r.runner.run(runInput([t]));
    expect(r.gateway.invokes).toHaveLength(0);
    expect(approvals.waited).toEqual([]);
  });

  it("fails closed: a throw, nothing, or anything but exactly { allow: true } refuses", async () => {
    const answers: unknown[] = [
      undefined,
      null,
      "allow",
      true,
      {},
      { allow: false },
      { allow: "yes" },
      { allow: true, deny: true, reason: "both" },
      { deny: true },
      { deny: true, reason: "" },
    ];
    for (const answer of answers) {
      const t = createNetFetchTool();
      const r = rig(callOnce("net.fetch", { url: "https://example.test/" }), [t], {
        scrapePreflight: (() => answer) as unknown as ScrapePreflight,
      });
      await r.runner.run(runInput([t]));
      expect(r.gateway.invokes, JSON.stringify(answer)).toHaveLength(0);
      expect(lastResults(r.provider.requests[1]!)[0]?.content, JSON.stringify(answer)).toMatch(
        /^denied: /,
      );
    }
    const t = createNetFetchTool();
    const boom = rig(callOnce("net.fetch", { url: "https://example.test/" }), [t], {
      scrapePreflight: () => {
        throw new Error("register file is at /home/someone/secret-path");
      },
    });
    await boom.runner.run(runInput([t]));
    expect(boom.gateway.invokes).toHaveLength(0);
    const seen = JSON.stringify(boom.provider.requests[1]);
    expect(seen).toContain("the scrape preflight failed");
    expect(seen).not.toContain("secret-path");
  });

  it("an async preflight is awaited, and a reason is scrubbed and clipped", async () => {
    const t = createNetFetchTool();
    const key = fakeTokens().anthropic;
    const r = rig(callOnce("net.fetch", { url: "https://example.test/" }), [t], {
      scrapePreflight: async () => {
        await Promise.resolve();
        return { deny: true, reason: `${key} ${"x".repeat(1000)}` };
      },
    });
    await r.runner.run(runInput([t]));
    const content = String(lastResults(r.provider.requests[1]!)[0]?.content);
    expect(content).not.toContain(key);
    expect(content.length).toBeLessThan(260);
  });

  it("judges the host the URL parser sees, not the one in front of an @", async () => {
    const t = createNetFetchTool();
    const hosts: string[] = [];
    const r = rig(callOnce("net.fetch", { url: "https://allowed.example@other.example/p" }), [t], {
      scrapePreflight: (host) => {
        hosts.push(host);
        return { allow: true };
      },
    });
    await r.runner.run(runInput([t]));
    expect(hosts).toEqual(["other.example"]);
  });

  it("applies to a local browser tool too, before it is authorized or executed", async () => {
    let ran = 0;
    const open = localTool("browser.open", () => {
      ran++;
      return { content: "page" };
    });
    const r = rig(callOnce("browser.open", { target: "https://blocked.example.test/" }), [open], {
      scrapePreflight: refuse("forbidden"),
    });
    await r.runner.run(runInput([open]));
    expect(ran).toBe(0);
    expect(r.gateway.authorizes).toHaveLength(0);
  });

  it("leaves tools that touch no host alone", async () => {
    const echo = localTool("echo", () => ({ content: "hi" }));
    let asked = 0;
    const r = rig(callOnce("echo", { text: "see https://example.test/ for more" }), [echo], {
      scrapePreflight: () => {
        asked++;
        return { deny: true, reason: "never" };
      },
    });
    await r.runner.run(runInput([echo]));
    expect(asked).toBe(0);
    expect(r.gateway.authorizes).toHaveLength(1);
  });
});

describe("which hosts a call touches", () => {
  it("recognises fetch and browser tools by name segment, not by substring", () => {
    for (const n of [
      "net.fetch",
      "browser.open",
      "mcp.playwright.browser_navigate",
      "web.scrape",
    ]) {
      expect(isWebTool(n), n).toBe(true);
    }
    for (const n of ["fs.read", "git", "docs.write", "webinar.plan", "prefetching"]) {
      expect(isWebTool(n), n).toBe(false);
    }
  });

  it("reads only http(s) hostnames, lower-cased, once each", () => {
    expect(hostsOfCall("net.fetch", { url: "https://A.example/x" })).toEqual(["a.example"]);
    expect(hostsOfCall("net.fetch", { url: "http://a.example:81/", headers: { x: "y" } })).toEqual([
      "a.example",
    ]);
    expect(
      hostsOfCall("browser.open", {
        urls: ["https://a.example/1", "https://A.example/2", "https://b.example"],
      }),
    ).toEqual(["a.example", "b.example"]);
    expect(hostsOfCall("browser.open", { target: "https://t.example/" })).toEqual(["t.example"]);
    expect(
      hostsOfCall("browser.open", { options: { nested: { url: "https://n.example/" } } }),
    ).toEqual(["n.example"]);
  });

  it("asks about the empty host when a web tool names none a parser can read", () => {
    expect(hostsOfCall("net.fetch", {})).toEqual([""]);
    expect(hostsOfCall("browser.open", { url: "file:///etc/passwd" })).toEqual([""]);
    expect(hostsOfCall("browser.open", { url: "not a url" })).toEqual([""]);
    expect(hostsOfCall("browser.open", { url: "https://" })).toEqual([""]);
    expect(hostsOfCall("browser.open", { url: 42 })).toEqual([""]);
  });

  it("asks about nothing for a tool that is not a web tool and names no URL argument", () => {
    expect(hostsOfCall("docs.write", { content: "https://a.example is a site" })).toEqual([]);
    expect(hostsOfCall("fs.read", { path: "/x" })).toEqual([]);
    // but a named URL argument counts for any tool
    expect(hostsOfCall("custom.get", { url: "https://a.example/" })).toEqual(["a.example"]);
  });

  it("refuses a call that names more hosts than it will check", async () => {
    const t = createNetFetchTool();
    const urls = Array.from({ length: 25 }, (_, i) => `https://h${i}.example/`);
    let asked = 0;
    const r = rig(callOnce("net.fetch", { urls }), [t], {
      scrapePreflight: () => {
        asked++;
        return { allow: true };
      },
    });
    await r.runner.run(runInput([t]));
    expect(asked).toBe(0);
    expect(r.gateway.invokes).toHaveLength(0);
  });
});
