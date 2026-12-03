import http, { type IncomingHttpHeaders } from "node:http";
import type { ApprovalCard } from "@hades/schemas";
import type { ConsoleApi } from "@hades/vaultd";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONSOLE_CSP, listenConsole, type ConsoleBackend, type ListeningConsole } from "../src";

/** vaultd's own console surface must satisfy the backend interface as it is. */
const _typePin = (api: ConsoleApi): ConsoleBackend => api;
void _typePin;

const PASS = "correct horse battery staple";

class CodedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const NOW = "2026-11-30T12:00:00.000Z";
const LATER = "2026-12-01T12:00:00.000Z";

function makeCard(over: Partial<ApprovalCard> & { id: string }): ApprovalCard {
  return {
    kind: "reserved-action",
    actionClass: "publish",
    title: "Publish the release notes",
    summary: "Run release.publish as a publish action with the arguments below.",
    facts: { tool: "release.publish", "arg.channel": "stable" },
    requestedBy: "run_1",
    requires: { stepUp: true, secondApprover: false },
    status: "pending",
    createdAt: NOW,
    expiresAt: LATER,
    ...over,
  };
}

/** In-memory console backend: approvals need the right passphrase, like the vault's. */
class FakeBackend implements ConsoleBackend {
  cards = new Map<string, ApprovalCard>();
  decideCalls: { id: string; decision: string; by: string; stepUp: unknown }[] = [];
  killed: { epoch: number; killed: boolean; reason?: string; at?: string } = {
    epoch: 0,
    killed: false,
  };
  throwOnList: Error | undefined;

  async list(filter?: { status?: ApprovalCard["status"] }) {
    if (this.throwOnList) throw this.throwOnList;
    return [...this.cards.values()].filter((c) => !filter?.status || c.status === filter.status);
  }
  async get(id: string) {
    return this.cards.get(id);
  }
  async decide(
    id: string,
    input: { decision: "approve" | "deny"; by: string; stepUp?: unknown },
  ): Promise<ApprovalCard> {
    this.decideCalls.push({ id, decision: input.decision, by: input.by, stepUp: input.stepUp });
    const c = this.cards.get(id);
    if (!c) throw new CodedError("approval", "unknown card");
    if (input.decision === "approve") {
      const p = input.stepUp as { method?: string; passphrase?: string } | undefined;
      if (!p || p.method !== "passphrase" || p.passphrase !== PASS) {
        throw new CodedError("step-up", "step-up failed: invalid");
      }
    }
    const next: ApprovalCard = {
      ...c,
      status: input.decision === "approve" ? "approved" : "denied",
      decidedBy: input.by,
      decidedAt: NOW,
    };
    this.cards.set(id, next);
    return next;
  }
  async digest() {
    return {
      expiringWithin24h: 1,
      weekly: { count: 1, target: 25, overTarget: false },
      text: "1 card waiting",
    };
  }
  async killState() {
    return this.killed;
  }
  async killAll(reason: string) {
    this.killed = { epoch: this.killed.epoch + 1, killed: true, reason, at: NOW };
  }
  async resetKill(by: string, stepUp: unknown) {
    const p = stepUp as { passphrase?: string } | undefined;
    if (p?.passphrase !== PASS) throw new CodedError("step-up", "step-up failed: invalid");
    this.killed = { epoch: this.killed.epoch, killed: false };
    void by;
  }
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
}

function request(
  port: number,
  method: string,
  path: string,
  o: { headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path, headers: o.headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(o.body);
  });
}

const clock = { t: Date.parse(NOW), now: () => new Date(clock.t) };

let backend: FakeBackend;
let con: ListeningConsole;
let afterCalls: ApprovalCard[];

async function start(
  opts: Parameters<typeof listenConsole>[0] extends infer D ? Partial<D> : never = {},
) {
  con = await listenConsole({
    backend,
    approvers: ["ceo", "cto"],
    clock,
    afterDecision: async (c) => {
      afterCalls.push(c);
      return "The company applied it.";
    },
    budgets: async () => ({
      period: "2026-11",
      rows: [
        {
          scope: "software-development",
          allocated: "USD 100",
          spent: "USD 1",
          remaining: "USD 99",
        },
      ],
    }),
    ...opts,
  });
}

beforeEach(async () => {
  clock.t = Date.parse(NOW);
  backend = new FakeBackend();
  afterCalls = [];
  backend.cards.set("card_1", makeCard({ id: "card_1" }));
  await start();
});
afterEach(async () => {
  await con.close();
});

/** Redeems a launch link and returns the cookie header value. */
async function login(): Promise<string> {
  const u = new URL(con.launchUrl());
  const r = await request(con.port, "GET", u.pathname + u.search);
  expect(r.status).toBe(303);
  const cookie = String(r.headers["set-cookie"]?.[0] ?? "").split(";")[0] ?? "";
  expect(cookie).toMatch(/^hades_console=/);
  return cookie;
}

const get = (path: string, cookie?: string, headers: Record<string, string> = {}) =>
  request(con.port, "GET", path, { headers: { ...(cookie ? { cookie } : {}), ...headers } });

const csrfOf = (page: string): string => /name="csrf" value="([^"]+)"/.exec(page)?.[1] ?? "";

function post(
  path: string,
  cookie: string,
  fields: Record<string, string>,
  o: { origin?: string | null; headers?: Record<string, string> } = {},
) {
  const body = new URLSearchParams(fields).toString();
  const origin = o.origin === undefined ? con.origin : o.origin;
  return request(con.port, "POST", path, {
    body,
    headers: {
      cookie,
      "content-type": "application/x-www-form-urlencoded",
      "content-length": String(Buffer.byteLength(body)),
      ...(origin ? { origin } : {}),
      ...o.headers,
    },
  });
}

/** A logged-in session with the CSRF token of the card page. */
async function session() {
  const cookie = await login();
  const csrf = csrfOf((await get("/cards/card_1", cookie)).text);
  expect(csrf.length).toBeGreaterThan(20);
  return { cookie, csrf };
}

describe("headers and assets", () => {
  it("sends the strict policy and hardening headers on every kind of response", async () => {
    const cookie = await login();
    for (const r of [
      await get("/", cookie),
      await get("/cards/card_1", cookie),
      await get("/budget", cookie),
      await get("/kill", cookie),
      await get("/static/console.css"),
      await get("/static/console.js"),
      await get("/nope", cookie),
      await get("/"), // no session: a 401 page still carries them
    ]) {
      expect(r.headers["content-security-policy"]).toBe(CONSOLE_CSP);
      expect(r.headers["x-content-type-options"]).toBe("nosniff");
      expect(r.headers["x-frame-options"]).toBe("DENY");
      expect(r.headers["referrer-policy"]).toBe("no-referrer");
      expect(r.headers["cache-control"]).toBe("no-store");
      expect(r.headers["cross-origin-opener-policy"]).toBe("same-origin");
    }
    expect(CONSOLE_CSP).toContain("default-src 'none'");
    expect(CONSOLE_CSP).not.toMatch(/unsafe-inline|unsafe-eval|\*|https?:/);
  });

  it("pages use no inline script or style, no handlers, and no asset from another origin", async () => {
    const cookie = await login();
    const pages = [
      (await get("/", cookie)).text,
      (await get("/?show=decided", cookie)).text,
      (await get("/cards/card_1", cookie)).text,
      (await get("/budget", cookie)).text,
      (await get("/kill", cookie)).text,
    ];
    for (const p of pages) {
      expect(p).not.toMatch(/<script(?![^>]*\bsrc=)/i);
      expect(p).not.toMatch(/<style/i);
      expect(p).not.toMatch(/\sstyle\s*=/i);
      expect(p).not.toMatch(/\son[a-z]+\s*=/i);
      expect(p).not.toMatch(/javascript:/i);
      for (const m of p.matchAll(/\b(?:src|href|action)\s*=\s*"([^"]*)"/gi)) {
        expect(m[1]).toMatch(/^[/#]/);
      }
    }
    const js = (await get("/static/console.js")).text;
    const css = (await get("/static/console.css")).text;
    expect(js).not.toMatch(
      /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|fetch\(|XMLHttpRequest/,
    );
    expect(css + js).not.toMatch(/https?:\/\//);
    expect(css).not.toMatch(/@import|url\(/);
  });

  it("is usable by keyboard: landmarks, skip link, labelled controls, real buttons", async () => {
    const cookie = await login();
    const card = (await get("/cards/card_1", cookie)).text;
    expect(card).toMatch(/<html lang="en">/);
    expect(card).toContain('<a class="skip" href="#main">');
    expect(card).toMatch(/<main id="main" tabindex="-1">/);
    expect(card).toMatch(/<nav aria-label="Console">/);
    expect(card).toMatch(/<h1>/);
    // every visible control has a label that points at it
    for (const id of ["method", "secret", "by"]) expect(card).toContain(`<label for="${id}">`);
    expect(card).toMatch(/<button type="submit" name="decision" value="approve">/);
    expect(card).toMatch(/<button[^>]*value="deny"/);
    expect(card).not.toMatch(/tabindex="[1-9]/); // no positive tabindex
    expect(card).not.toMatch(/<div[^>]*onclick|<span[^>]*role="button"/);
    const kill = (await get("/kill", cookie)).text;
    expect(kill).toContain('<label for="reason">');
    expect(kill).toMatch(/<label class="inline"/); // the checkbox is wrapped by its label
    expect((await get("/static/console.css")).text).toMatch(/:focus-visible/);
  });
});

describe("launch, session and host checks", () => {
  it("opens a session once per launch key, with a strict cookie, and refuses the key a second time", async () => {
    const u = new URL(con.launchUrl());
    const first = await request(con.port, "GET", u.pathname + u.search);
    expect(first.status).toBe(303);
    expect(first.headers.location).toBe("/");
    const setCookie = String(first.headers["set-cookie"]?.[0]);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    expect(setCookie).toMatch(/Path=\//);
    const second = await request(con.port, "GET", u.pathname + u.search);
    expect(second.status).toBe(403);
    expect((await request(con.port, "GET", "/launch?key=nope")).status).toBe(403);
    expect((await request(con.port, "GET", "/launch")).status).toBe(403);
  });

  it("shows no card data without a session", async () => {
    for (const p of ["/", "/cards/card_1", "/budget", "/kill"]) {
      const r = await get(p);
      expect(r.status).toBe(401);
      expect(r.text).not.toContain("Publish the release notes");
    }
    expect((await get("/", "hades_console=" + "A".repeat(43))).status).toBe(401);
    expect((await get("/", "hades_console=short")).status).toBe(401);
  });

  it("refuses an unknown Host header, which is what DNS rebinding sends", async () => {
    const cookie = await login();
    for (const host of [
      "evil.example",
      "evil.example:80",
      `evil.example:${con.port}`,
      "127.0.0.1",
    ]) {
      const r = await get("/", cookie, { host });
      expect(r.status).toBe(403);
      expect(r.text).not.toContain("release notes");
    }
    expect((await get("/", cookie, { host: `localhost:${con.port}` })).status).toBe(200);
  });

  it("expires an idle session and an old one", async () => {
    await con.close();
    await start({ limits: { sessionIdleMs: 60_000, sessionMaxMs: 10 * 60_000 } });
    const cookie = await login();
    expect((await get("/", cookie)).status).toBe(200);
    clock.t += 59_000;
    expect((await get("/", cookie)).status).toBe(200); // activity resets the idle clock
    clock.t += 61_000;
    expect((await get("/", cookie)).status).toBe(401);
    const again = await login();
    for (let i = 0; i < 12; i++) {
      clock.t += 50_000;
      await get("/", again);
    }
    clock.t += 1_000;
    expect((await get("/", again)).status).toBe(401); // past the absolute limit though never idle
  });

  it("a launch key that is not used in time stops working", async () => {
    const u = new URL(con.launchUrl());
    clock.t += 11 * 60_000;
    expect((await request(con.port, "GET", u.pathname + u.search)).status).toBe(403);
  });

  it("rejects other methods, odd targets and unknown routes", async () => {
    const cookie = await login();
    expect((await request(con.port, "DELETE", "/", { headers: { cookie } })).status).toBe(405);
    expect((await request(con.port, "PUT", "/kill", { headers: { cookie } })).status).toBe(405);
    expect((await get("/nope", cookie)).status).toBe(404);
    expect((await get("/cards/../../etc/passwd", cookie)).status).toBe(404);
    expect((await get("/cards/bad%20id", cookie)).status).toBe(404);
    expect((await get("/cards/card_1/decide", cookie)).status).toBe(404); // POST only
    expect(
      (await request(con.port, "GET", "//evil.example/", { headers: { cookie } })).status,
    ).toBe(400);
  });
});

const approve = { decision: "approve", method: "passphrase", secret: PASS, by: "ceo" };

describe("CSRF", () => {
  it("refuses a POST with no token, a wrong token or another session's token", async () => {
    const { cookie, csrf } = await session();
    const other = await session();
    for (const csrfField of [undefined, "", "wrong", csrf.slice(0, -1), other.csrf]) {
      const r = await post("/cards/card_1/decide", cookie, {
        ...approve,
        ...(csrfField === undefined ? {} : { csrf: csrfField }),
      });
      expect(r.status).toBe(403);
    }
    expect(backend.decideCalls).toEqual([]);
    expect(backend.cards.get("card_1")?.status).toBe("pending");
  });

  it("refuses a POST whose Origin is missing or foreign, even with the right token", async () => {
    const { cookie, csrf } = await session();
    for (const origin of [
      null,
      "http://evil.example",
      "null",
      `http://localhost:${con.port}`,
      "https://127.0.0.1",
    ]) {
      const r = await post("/cards/card_1/decide", cookie, { ...approve, csrf }, { origin });
      expect(r.status).toBe(403);
    }
    // Fetch Metadata says the request came from another site
    const cross = await post(
      "/cards/card_1/decide",
      cookie,
      { ...approve, csrf },
      { headers: { "sec-fetch-site": "cross-site" } },
    );
    expect(cross.status).toBe(403);
    const sameSite = await post(
      "/cards/card_1/decide",
      cookie,
      { ...approve, csrf },
      { headers: { "sec-fetch-site": "same-site" } },
    );
    expect(sameSite.status).toBe(403);
    expect(backend.decideCalls).toEqual([]);
  });

  it("refuses a POST without a session even with a token from another one", async () => {
    const { csrf } = await session();
    const r = await post("/cards/card_1/decide", "hades_console=" + "B".repeat(43), {
      ...approve,
      csrf,
    });
    expect(r.status).toBe(401);
    expect(backend.decideCalls).toEqual([]);
  });

  it("refuses odd bodies: wrong type, too large, unknown route", async () => {
    const { cookie, csrf } = await session();
    const json = await request(con.port, "POST", "/cards/card_1/decide", {
      body: JSON.stringify({ ...approve, csrf }),
      headers: { cookie, origin: con.origin, "content-type": "application/json" },
    });
    expect(json.status).toBe(415);
    const big = await post("/cards/card_1/decide", cookie, {
      csrf,
      decision: "deny",
      pad: "x".repeat(20_000),
    });
    expect(big.status).toBe(413);
    expect((await post("/cards/card_1/other", cookie, { csrf })).status).toBe(404);
    expect(backend.decideCalls).toEqual([]);
  });
});

describe("approving", () => {
  it("names its session in the proof by a hash of the cookie, never the cookie itself (F11)", async () => {
    const { cookie, csrf } = await session();
    const r = await post("/cards/card_1/decide", cookie, {
      csrf,
      decision: "approve",
      method: "passphrase",
      secret: PASS,
      by: "ceo",
    });
    expect(r.status).toBeLessThan(400);
    const proof = backend.decideCalls.at(-1)?.stepUp as { session?: string } | undefined;
    expect(proof?.session).toMatch(/^s-[0-9a-f]{32}$/);
    const raw = /hades_console=([A-Za-z0-9_-]+)/.exec(cookie)?.[1] ?? "";
    expect(raw.length).toBeGreaterThan(10);
    expect(proof?.session).not.toContain(raw);
  });

  it("refuses an approval that carries no proof, and does not call the vault", async () => {
    const { cookie, csrf } = await session();
    for (const secret of ["", undefined]) {
      const r = await post("/cards/card_1/decide", cookie, {
        csrf,
        decision: "approve",
        by: "ceo",
        ...(secret === undefined ? {} : { secret }),
      });
      expect(r.status).toBe(400);
      expect(r.text).toContain("passphrase or a one-time code");
    }
    const badTotp = await post("/cards/card_1/decide", cookie, {
      csrf,
      decision: "approve",
      method: "totp",
      secret: "abc",
      by: "ceo",
    });
    expect(badTotp.status).toBe(400);
    expect(backend.decideCalls).toEqual([]);
    expect(backend.cards.get("card_1")?.status).toBe("pending");
  });

  it("passes a wrong proof to the vault, which refuses; the card stays pending and nothing is echoed", async () => {
    const { cookie, csrf } = await session();
    const wrong = "not the passphrase";
    const r = await post("/cards/card_1/decide", cookie, {
      csrf,
      decision: "approve",
      method: "passphrase",
      secret: wrong,
      by: "ceo",
    });
    expect(r.status).toBe(403);
    expect(r.text).toContain("step-up failed");
    expect(r.text).not.toContain(wrong);
    expect(backend.cards.get("card_1")?.status).toBe("pending");
    expect(afterCalls).toEqual([]);
  });

  it("approves with the right proof, tells the company, and never echoes the secret", async () => {
    const { cookie, csrf } = await session();
    const r = await post("/cards/card_1/decide", cookie, { csrf, ...approve });
    expect(r.status).toBe(200);
    expect(r.text).toContain("Card card_1 is now approved.");
    expect(r.text).toContain("The company applied it.");
    expect(r.text).not.toContain(PASS);
    expect(backend.decideCalls).toEqual([
      {
        id: "card_1",
        decision: "approve",
        by: "ceo",
        stepUp: {
          method: "passphrase",
          passphrase: PASS,
          session: expect.stringMatching(/^s-[0-9a-f]{32}$/),
        },
      },
    ]);
    expect(afterCalls.map((c) => c.id)).toEqual(["card_1"]);
    // the card page no longer offers a form
    const page = (await get("/cards/card_1", cookie)).text;
    expect(page).not.toContain("<form");
    expect(page).toContain("approved");
    // and a second decision is refused as already decided
    const again = await post("/cards/card_1/decide", cookie, { csrf, ...approve });
    expect(again.status).toBe(409);
  });

  it("sends a one-time code as a totp proof", async () => {
    const { cookie, csrf } = await session();
    await post("/cards/card_1/decide", cookie, {
      csrf,
      decision: "approve",
      method: "totp",
      secret: " 123456 ",
      by: "ceo",
    });
    expect(backend.decideCalls[0]?.stepUp).toEqual({
      method: "totp",
      code: "123456",
      session: expect.stringMatching(/^s-[0-9a-f]{32}$/),
    });
  });

  it("denies without any proof", async () => {
    const { cookie, csrf } = await session();
    const r = await post("/cards/card_1/decide", cookie, { csrf, decision: "deny", by: "ceo" });
    expect(r.status).toBe(200);
    expect(backend.cards.get("card_1")?.status).toBe("denied");
    expect(backend.decideCalls[0]).toMatchObject({ decision: "deny", stepUp: undefined });
  });

  it("only accepts an approver from the configured list", async () => {
    const { cookie, csrf } = await session();
    const r = await post("/cards/card_1/decide", cookie, { csrf, ...approve, by: "mallory" });
    expect(r.status).toBe(400);
    expect(backend.decideCalls).toEqual([]);
    const ok = await post("/cards/card_1/decide", cookie, { csrf, ...approve, by: "cto" });
    expect(ok.status).toBe(200);
    expect(backend.decideCalls[0]?.by).toBe("cto");
  });

  it("says nothing more than a fixed message when applying the decision fails", async () => {
    await con.close();
    await start({
      afterDecision: async () => {
        throw new Error("/secret/path leaked");
      },
    });
    const { cookie, csrf } = await session();
    const r = await post("/cards/card_1/decide", cookie, { csrf, ...approve });
    expect(r.status).toBe(200);
    expect(r.text).toContain("recorded in the vault");
    expect(r.text).not.toContain("/secret/path");
  });

  it("closes the session after too many wrong proofs", async () => {
    await con.close();
    await start({ limits: { maxFailedStepUps: 3 } });
    const { cookie, csrf } = await session();
    const wrong = { csrf, decision: "approve", method: "passphrase", secret: "x", by: "ceo" };
    expect((await post("/cards/card_1/decide", cookie, wrong)).status).toBe(403);
    expect((await post("/cards/card_1/decide", cookie, wrong)).status).toBe(403);
    const last = await post("/cards/card_1/decide", cookie, wrong);
    expect(last.status).toBe(403);
    expect(String(last.headers["set-cookie"])).toMatch(/Max-Age=0/);
    expect((await get("/", cookie)).status).toBe(401);
    expect(con.handle.sessionCount()).toBe(0);
  });

  it("refuses a card that is not there", async () => {
    const { cookie, csrf } = await session();
    expect((await post("/cards/card_404/decide", cookie, { csrf, ...approve })).status).toBe(404);
    expect((await get("/cards/card_404", cookie)).status).toBe(404);
  });
});

describe("card text is data", () => {
  const evil = "<img src=x onerror=alert(1)>";

  beforeEach(() => {
    backend.cards.set(
      "card_x",
      makeCard({
        id: "card_x",
        title: evil,
        summary: '"><script>alert(1)</script> ‮evil',
        facts: {
          "<b>key</b>": "<svg onload=alert(1)>",
          plain: "USD 12.500000",
          spoof: "a\u0000b​c",
        },
        requestedBy: "<i>run</i>",
        tool: 'a"b',
      }),
    );
  });

  it("renders markup in a title, summary, fact, requester or tool as text", async () => {
    const cookie = await login();
    for (const path of ["/", "/cards/card_x"]) {
      const r = await get(path, cookie);
      expect(r.status).toBe(200);
      expect(r.text).toContain("&lt;img src=x onerror=alert(1)&gt;");
      for (const raw of [
        "<img src=x",
        "<script>alert",
        "<svg",
        "<b>key",
        "<i>run",
        'tool"b',
        'a"b',
      ]) {
        expect(r.text).not.toContain(raw);
      }
      expect(r.text).not.toContain("‮");
    }
    const card = (await get("/cards/card_x", cookie)).text;
    expect(card).toContain("&lt;b&gt;key&lt;/b&gt;");
    expect(card).toContain("&lt;svg onload=alert(1)&gt;");
    expect(card).toContain("a&quot;b");
    expect(card).toContain("<td>a b c</td>"); // control and zero-width characters became spaces
    // eslint-disable-next-line no-control-regex
    expect(card).not.toMatch(/[\u0000\u200b]/);
  });

  it("shows ordinary facts exactly as the vault restated them", async () => {
    const cookie = await login();
    const page = (await get("/cards/card_1", cookie)).text;
    expect(page).toContain("<td>release.publish</td>");
    expect(page).toContain("<td>stable</td>");
    expect(page).toContain("Run release.publish as a publish action with the arguments below.");
    const x = (await get("/cards/card_x", cookie)).text;
    expect(x).toContain("<td>USD 12.500000</td>");
  });

  it("lists pending cards soonest expiry first, hides expired ones, and lists decided ones apart", async () => {
    backend.cards.set(
      "card_soon",
      makeCard({ id: "card_soon", title: "Soon", expiresAt: "2026-11-30T13:00:00.000Z" }),
    );
    backend.cards.set(
      "card_gone",
      makeCard({ id: "card_gone", title: "Gone", expiresAt: "2026-11-30T11:00:00.000Z" }),
    );
    backend.cards.set(
      "card_done",
      makeCard({ id: "card_done", title: "Done", status: "approved", decidedBy: "ceo" }),
    );
    const cookie = await login();
    const inbox = (await get("/", cookie)).text;
    expect(inbox.indexOf("Soon")).toBeGreaterThan(-1);
    expect(inbox.indexOf("Soon")).toBeLessThan(inbox.indexOf("Publish the release notes"));
    expect(inbox).not.toContain("Gone");
    expect(inbox).not.toContain(">Done<");
    expect(inbox).toContain("1 card waiting");
    const decided = (await get("/?show=decided", cookie)).text;
    expect(decided).toContain("Done");
    expect(decided).not.toContain("Publish the release notes");
  });
});

describe("kill switch and budget", () => {
  it("engages with a reason and a confirmation, with no presence proof, and shows the banner", async () => {
    const { cookie, csrf } = await session();
    const kill = await get("/kill", cookie);
    expect(kill.text).not.toContain("Reset kill switch");
    expect((await post("/kill", cookie, { csrf, reason: "" })).status).toBe(400);
    expect((await post("/kill", cookie, { csrf, reason: "stop", confirm: "no" })).status).toBe(400);
    expect(backend.killed.killed).toBe(false);
    const r = await post("/kill", cookie, { csrf, reason: "runaway agent", confirm: "yes" });
    expect(r.status).toBe(200);
    expect(backend.killed).toMatchObject({ killed: true, reason: "runaway agent" });
    const inbox = (await get("/", cookie)).text;
    expect(inbox).toContain("Kill switch engaged: runaway agent");
    expect((await get("/kill", cookie)).text).toContain("Reset kill switch");
  });

  it("resets only with a presence proof", async () => {
    const { cookie, csrf } = await session();
    await backend.killAll("test");
    expect((await post("/kill/reset", cookie, { csrf, secret: "", by: "ceo" })).status).toBe(400);
    expect((await post("/kill/reset", cookie, { csrf, secret: "wrong", by: "ceo" })).status).toBe(
      403,
    );
    expect(backend.killed.killed).toBe(true);
    expect((await post("/kill/reset", cookie, { csrf, secret: PASS, by: "ceo" })).status).toBe(200);
    expect(backend.killed.killed).toBe(false);
  });

  it("needs the token and Origin for the kill switch too", async () => {
    const { cookie } = await session();
    expect((await post("/kill", cookie, { reason: "x", confirm: "yes" })).status).toBe(403);
    expect(backend.killed.killed).toBe(false);
  });

  it("shows budget envelopes, or says the budget is not connected", async () => {
    const cookie = await login();
    const page = (await get("/budget", cookie)).text;
    expect(page).toContain("software-development");
    expect(page).toContain("USD 99");
    await con.close();
    await start({ budgets: undefined });
    const cookie2 = await login();
    expect((await get("/budget", cookie2)).text).toContain("not connected");
  });
});

describe("failures say little", () => {
  it("answers an unexpected backend error with a fixed message", async () => {
    const cookie = await login();
    backend.throwOnList = new Error("ENOENT /home/user/.hades/vault/keystore.json");
    const r = await get("/", cookie);
    expect(r.status).toBe(500);
    expect(r.text).toContain("internal error");
    expect(r.text).not.toContain("keystore");
    expect(r.text).not.toContain("/home/user");
  });

  it("reports an unreachable vault without detail", async () => {
    const cookie = await login();
    backend.throwOnList = new CodedError("unavailable", "connect ECONNREFUSED /run/x.sock");
    const r = await get("/", cookie);
    expect(r.status).toBe(503);
    expect(r.text).toContain("not reachable");
    expect(r.text).not.toContain("ECONNREFUSED");
  });

  it("only listens on a loopback address", async () => {
    await expect(listenConsole({ backend }, { host: "0.0.0.0" })).rejects.toThrow(/loopback/);
  });
});
