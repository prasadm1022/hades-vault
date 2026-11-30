/**
 * HV-028 (Anthropic provider), HV-029 (OpenAI-compatible provider, including a local fake
 * server), and the retry policy they share. No network beyond a loopback fake server; sleeps are
 * faked.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { EgressPort, EgressRequest, EgressResponse, ProviderRequest } from "@hades/schemas";
import {
  AbortError,
  AnthropicProvider,
  OpenAICompatibleProvider,
  ProviderError,
  kindForStatus,
  parseRetryAfter,
  withRetry,
  type Provider,
} from "../src/index";
import anthropic from "./fixtures/anthropic.json";
import openai from "./fixtures/openai.json";
import { FakeEgress } from "./helpers";

const REQ: ProviderRequest = {
  model: "claude-example-model",
  system: "You are a careful assistant.",
  maxTokens: 1024,
  temperature: 0.2,
  stopSequences: ["END"],
  tools: [
    {
      name: "fs.read",
      description: "Read a file.",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      actionClass: "read",
    },
    {
      name: "git",
      description: "Run git.",
      inputSchema: { type: "object", properties: {} },
      actionClass: "write-external",
    },
  ],
  messages: [
    { role: "user", content: [{ type: "text", text: "Read README.md and summarise it." }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Reading it." },
        { type: "tool_use", id: "toolu_01", name: "fs.read", input: { path: "README.md" } },
      ],
    },
    {
      role: "user",
      content: [{ type: "tool_result", toolUseId: "toolu_01", content: "# Title", isError: false }],
    },
  ],
};

const json = (v: unknown): { body: string } => ({ body: JSON.stringify(v) });

/** A sleep that records the delays it was asked for and returns at once. */
function fakeSleep() {
  const delays: number[] = [];
  return { delays, sleep: async (ms: number) => void delays.push(ms) };
}

describe("withRetry", () => {
  const err = (
    kind: ConstructorParameters<typeof ProviderError>[0]["kind"],
    retryAfterMs?: number,
  ) =>
    new ProviderError({
      kind,
      providerId: "p",
      message: "m",
      ...(retryAfterMs ? { retryAfterMs } : {}),
    });

  it("backs off exponentially with jitter, capped, and gives up after maxAttempts", async () => {
    const s = fakeSleep();
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw err("server");
        },
        { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 500, random: () => 0.5, sleep: s.sleep },
      ),
    ).rejects.toMatchObject({ kind: "server" });
    expect(calls).toBe(5);
    // floor(0.5 * min(cap, base * 2^attempt)) for attempts 0..3
    expect(s.delays).toEqual([50, 100, 200, 250]);
  });

  it("never waits less than a server-provided retry-after", async () => {
    const s = fakeSleep();
    let n = 0;
    const out = await withRetry(
      async () => {
        if (n++ === 0) throw err("rate_limited", 7000);
        return "ok";
      },
      { baseDelayMs: 10, random: () => 0, sleep: s.sleep },
    );
    expect(out).toBe("ok");
    expect(s.delays).toEqual([7000]);
  });

  it("caps even a long retry-after at maxDelayMs", async () => {
    const s = fakeSleep();
    let n = 0;
    await withRetry(
      async () => {
        if (n++ === 0) throw err("rate_limited", 600_000);
        return 1;
      },
      { maxDelayMs: 20_000, sleep: s.sleep },
    );
    expect(s.delays).toEqual([20_000]);
  });

  it("does not retry errors that are not marked retryable, or errors that are not provider errors", async () => {
    for (const e of [err("invalid_request"), err("auth"), err("client"), new Error("boom")]) {
      let calls = 0;
      await expect(
        withRetry(
          async () => {
            calls++;
            throw e;
          },
          { sleep: fakeSleep().sleep },
        ),
      ).rejects.toBe(e);
      expect(calls).toBe(1);
    }
  });

  it("reports each retry to onRetry", async () => {
    const seen: [string, number][] = [];
    let n = 0;
    await withRetry(
      async () => {
        if (n++ < 2) throw err("overloaded");
        return 1;
      },
      {
        random: () => 1 - Number.EPSILON,
        baseDelayMs: 10,
        sleep: fakeSleep().sleep,
        onRetry: (e, d) => seen.push([e.kind, d]),
      },
    );
    expect(seen).toEqual([
      ["overloaded", 9],
      ["overloaded", 19],
    ]);
  });

  it("stops at once when the signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    let calls = 0;
    await expect(
      withRetry(async () => void calls++, { signal: ac.signal, sleep: fakeSleep().sleep }),
    ).rejects.toBeInstanceOf(AbortError);
    expect(calls).toBe(0);
  });

  it("parses Retry-After as seconds or an HTTP date", () => {
    const now = new Date("2026-11-30T12:00:00Z");
    expect(parseRetryAfter("3", now)).toBe(3000);
    expect(parseRetryAfter("0", now)).toBe(0);
    expect(parseRetryAfter("Mon, 30 Nov 2026 12:00:10 GMT", now)).toBe(10_000);
    expect(parseRetryAfter("Mon, 30 Nov 2026 11:00:00 GMT", now)).toBe(0);
    expect(parseRetryAfter("soon", now)).toBeUndefined();
    expect(parseRetryAfter(undefined, now)).toBeUndefined();
  });

  it("classifies HTTP statuses", () => {
    expect(kindForStatus(429)).toBe("rate_limited");
    expect(kindForStatus(529)).toBe("overloaded");
    expect(kindForStatus(503)).toBe("overloaded");
    expect(kindForStatus(500)).toBe("server");
    expect(kindForStatus(408)).toBe("timeout");
    expect(kindForStatus(401)).toBe("auth");
    expect(kindForStatus(403)).toBe("auth");
    expect(kindForStatus(404)).toBe("not_found");
    expect(kindForStatus(400)).toBe("invalid_request");
    expect(kindForStatus(422)).toBe("invalid_request");
    expect(kindForStatus(418)).toBe("client");
  });
});

describe("AnthropicProvider (HV-028)", () => {
  const make = (
    egress: EgressPort,
    o: Partial<ConstructorParameters<typeof AnthropicProvider>[0]> = {},
  ) => {
    const s = fakeSleep();
    return {
      s,
      provider: new AnthropicProvider({
        egress,
        retry: { sleep: s.sleep, random: () => 0.5 },
        ...o,
      }),
    };
  };

  it("sends the golden request through the egress port with the key held by handle", async () => {
    const egress = new FakeEgress(() => json(anthropic.toolUse));
    const { provider } = make(egress);
    const res = await provider.complete(REQ, { token: "tok_run" });

    expect(egress.requests).toHaveLength(1);
    const { req, token } = egress.requests[0]!;
    expect(token).toBe("tok_run");
    expect(req.method).toBe("POST");
    expect(req.url).toBe("https://api.anthropic.com/v1/messages");
    expect(JSON.parse(req.body!)).toEqual(anthropic.requestGolden);
    expect(req.headers["anthropic-version"]).toBe("2023-06-01");
    expect(req.headers["content-type"]).toBe("application/json");
    // The credential is a handle for vaultd to inject; the runtime never writes a key header.
    expect(req.auth).toEqual({
      handle: "hv-secret://llm/anthropic",
      scheme: "header",
      header: "x-api-key",
    });
    expect(Object.keys(req.headers).map((h) => h.toLowerCase())).not.toContain("x-api-key");
    expect(Object.keys(req.headers).map((h) => h.toLowerCase())).not.toContain("authorization");

    expect(res.stopReason).toBe("tool_use");
    expect(res.message.content[1]).toMatchObject({ type: "tool_use", name: "fs.read" });
  });

  it("maps cache token usage", async () => {
    const { provider } = make(new FakeEgress(() => json(anthropic.toolUse)));
    const res = await provider.complete(REQ, { token: "t" });
    expect(res.usage).toEqual({
      inputTokens: 2095,
      outputTokens: 84,
      cacheReadTokens: 400,
      cacheWriteTokens: 1500,
    });
  });

  it("honours a custom id, base URL and secret handle", async () => {
    const egress = new FakeEgress(() => json(anthropic.text));
    const { provider } = make(egress, {
      id: "anthropic-eu",
      baseUrl: "https://eu.example.test///",
      secretHandle: "hv-secret://llm/eu-key",
    });
    expect(provider.id).toBe("anthropic-eu");
    await provider.complete(REQ, { token: "t" });
    expect(egress.requests[0]!.req.url).toBe("https://eu.example.test/v1/messages");
    expect(egress.requests[0]!.req.auth?.handle).toBe("hv-secret://llm/eu-key");
  });

  it.each([
    [429, anthropic.errorRateLimit],
    [500, { type: "error", error: { type: "api_error", message: "Internal" } }],
    [502, {}],
    [503, anthropic.errorOverloaded],
    [529, anthropic.errorOverloaded],
  ])("retries status %i with backoff and then succeeds", async (status, body) => {
    const egress = new FakeEgress((_r, n) =>
      n <= 2 ? { status, body: JSON.stringify(body) } : json(anthropic.text),
    );
    const { provider, s } = make(egress);
    const res = await provider.complete(REQ, { token: "t" });
    expect(res.stopReason).toBe("end_turn");
    expect(egress.requests).toHaveLength(3);
    expect(s.delays).toEqual([250, 500]); // random 0.5 of 500 and 1000
  });

  it("waits for Retry-After on a 429", async () => {
    const egress = new FakeEgress((_r, n) =>
      n === 1
        ? {
            status: 429,
            headers: { "Retry-After": "4" },
            body: JSON.stringify(anthropic.errorRateLimit),
          }
        : json(anthropic.text),
    );
    const { provider, s } = make(egress);
    await provider.complete(REQ, { token: "t" });
    expect(s.delays).toEqual([4000]);
  });

  it("retries a network failure", async () => {
    const egress = new FakeEgress((_r, n) =>
      n === 1 ? new Error("ECONNRESET") : json(anthropic.text),
    );
    const { provider } = make(egress);
    await expect(provider.complete(REQ, { token: "t" })).resolves.toMatchObject({
      stopReason: "end_turn",
    });
    expect(egress.requests).toHaveLength(2);
  });

  it("gives up after the attempt limit and reports the last error kind", async () => {
    const egress = new FakeEgress(() => ({
      status: 529,
      body: JSON.stringify(anthropic.errorOverloaded),
    }));
    const { provider } = make(egress, {
      retry: { maxAttempts: 3, sleep: fakeSleep().sleep, random: () => 0 },
    });
    await expect(provider.complete(REQ, { token: "t" })).rejects.toMatchObject({
      kind: "overloaded",
      status: 529,
      retryable: true,
    });
    expect(egress.requests).toHaveLength(3);
  });

  it.each([
    [400, "invalid_request"],
    [401, "auth"],
    [403, "auth"],
    [404, "not_found"],
    [413, "invalid_request"],
    [422, "invalid_request"],
    [418, "client"],
  ])("does not retry status %i", async (status, kind) => {
    const egress = new FakeEgress(() => ({ status, body: JSON.stringify(anthropic.errorInvalid) }));
    const { provider, s } = make(egress);
    await expect(provider.complete(REQ, { token: "t" })).rejects.toMatchObject({
      kind,
      status,
      retryable: false,
    });
    expect(egress.requests).toHaveLength(1);
    expect(s.delays).toEqual([]);
  });

  it("puts the API's own error text in the error but never the request body", async () => {
    const secretish = "planted-prompt-content-should-not-leak";
    const egress = new FakeEgress(() => ({
      status: 400,
      body: JSON.stringify(anthropic.errorInvalid),
    }));
    const { provider } = make(egress);
    const req: ProviderRequest = {
      ...REQ,
      messages: [{ role: "user", content: [{ type: "text", text: secretish }] }],
    };
    const e = await provider
      .complete(req, { token: "tok_secret_token_value" })
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProviderError);
    const msg = (e as Error).message;
    expect(msg).toContain("invalid_request_error");
    expect(msg).toContain("max_tokens: Field required");
    expect(msg).not.toContain(secretish);
    expect(msg).not.toContain("tok_secret_token_value");
  });

  it("treats a non-JSON success body and a wrong-shaped body as bad_response, without retrying", async () => {
    for (const body of ["<html>gateway</html>", JSON.stringify({ hello: "world" })]) {
      const egress = new FakeEgress(() => ({ body }));
      const { provider } = make(egress);
      await expect(provider.complete(REQ, { token: "t" })).rejects.toMatchObject({
        kind: "bad_response",
        retryable: false,
      });
      expect(egress.requests).toHaveLength(1);
    }
  });

  it("copes with an error body that is not JSON", async () => {
    const egress = new FakeEgress(() => ({ status: 400, body: "<html>nope</html>" }));
    const { provider } = make(egress);
    await expect(provider.complete(REQ, { token: "t" })).rejects.toMatchObject({
      kind: "invalid_request",
      message: expect.stringContaining("non-JSON error body"),
    });
  });

  it("rejects an unknown stop reason as bad_response", async () => {
    const { provider } = make(new FakeEgress(() => json(anthropic.unknownStop)));
    await expect(provider.complete(REQ, { token: "t" })).rejects.toMatchObject({
      kind: "bad_response",
    });
  });

  it("stops at once for an aborted signal and aborts a backoff wait", async () => {
    const egress = new FakeEgress(() => json(anthropic.text));
    const { provider } = make(egress);
    const done = new AbortController();
    done.abort();
    await expect(
      provider.complete(REQ, { token: "t", signal: done.signal }),
    ).rejects.toBeInstanceOf(AbortError);
    expect(egress.requests).toHaveLength(0);

    const ac = new AbortController();
    let sleepStarted!: () => void;
    const sleeping = new Promise<void>((r) => (sleepStarted = r));
    const waiting = new AnthropicProvider({
      egress: new FakeEgress(() => ({ status: 503, body: "{}" })),
      retry: {
        sleep: (_ms, signal) =>
          new Promise<void>((_res, rej) => {
            signal?.addEventListener("abort", () => rej(new AbortError()), { once: true });
            sleepStarted();
          }),
      },
    });
    const p = waiting.complete(REQ, { token: "t", signal: ac.signal });
    await sleeping; // the provider is now waiting out a backoff
    ac.abort();
    await expect(p).rejects.toBeInstanceOf(AbortError);
  });
});

// --- OpenAI-compatible, against a real loopback server ----------------------------------------

interface Seen {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
}

function startFakeOpenAI(
  answer: (
    seen: Seen,
    n: number,
  ) => { status?: number; body: unknown; headers?: Record<string, string> },
): Promise<{ baseUrl: string; seen: Seen[]; server: Server }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const s: Seen = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>,
      };
      seen.push(s);
      const a = answer(s, seen.length);
      res.writeHead(a.status ?? 200, { "content-type": "application/json", ...a.headers });
      res.end(JSON.stringify(a.body));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        seen,
        server,
      }),
    ),
  );
}

/** Egress that forwards to the loopback fake. It injects no credential, like a test double of vaultd. */
function loopbackEgress(): { egress: EgressPort; requests: EgressRequest[] } {
  const requests: EgressRequest[] = [];
  return {
    requests,
    egress: {
      async fetch(req): Promise<EgressResponse> {
        requests.push(req);
        const r = await fetch(req.url, {
          method: req.method,
          headers: req.headers,
          ...(req.body !== undefined ? { body: req.body } : {}),
        });
        const headers: Record<string, string> = {};
        r.headers.forEach((v, k) => (headers[k] = v));
        return {
          status: r.status,
          headers,
          body: await r.text(),
          taint: { tainted: true, sources: [] },
        };
      },
    },
  };
}

describe("OpenAICompatibleProvider (HV-029)", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  });
  const start = async (...a: Parameters<typeof startFakeOpenAI>) => {
    const f = await startFakeOpenAI(...a);
    servers.push(f.server);
    return f;
  };
  const sleeper = () => ({ sleep: fakeSleep().sleep, random: () => 0 });

  it("sends the golden request to a local server and parses its tool calls", async () => {
    const fake = await start(() => ({ body: openai.toolCalls }));
    const { egress, requests } = loopbackEgress();
    const provider = new OpenAICompatibleProvider({
      egress,
      baseUrl: fake.baseUrl,
      id: "local-specialist",
      auth: false,
      retry: sleeper(),
    });
    const res = await provider.complete({ ...REQ, model: "local-model" }, { token: "tok_run" });

    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0]!.method).toBe("POST");
    expect(fake.seen[0]!.url).toBe("/v1/chat/completions");
    expect(fake.seen[0]!.body).toEqual(openai.requestGolden);
    expect(requests[0]!.auth).toBeUndefined(); // a local server that needs no key
    expect(res.stopReason).toBe("tool_use");
    expect(res.message.content).toEqual([
      { type: "tool_use", id: "call_a", name: "fs.read", input: { path: "a.txt" } },
      { type: "tool_use", id: "call_b", name: "git", input: { subcommand: "status" } },
    ]);
    expect(res.usage).toEqual({
      inputTokens: 1695,
      outputTokens: 84,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
    });
  });

  it("asks vaultd to attach a bearer credential by handle when the server needs one", async () => {
    const fake = await start(() => ({ body: openai.text }));
    const { egress, requests } = loopbackEgress();
    const provider = new OpenAICompatibleProvider({
      egress,
      baseUrl: fake.baseUrl,
      retry: sleeper(),
    });
    await provider.complete({ ...REQ, model: "local-model" }, { token: "t" });
    expect(requests[0]!.auth).toEqual({ handle: "hv-secret://llm/openai", scheme: "bearer" });
    // Nothing in the runtime's own request carries a key.
    expect(fake.seen[0]!.headers.authorization).toBeUndefined();
  });

  it("retries a 429 and a 500 from the server, then succeeds", async () => {
    const fake = await start((_s, n) =>
      n === 1
        ? { status: 429, body: openai.errorRateLimit, headers: { "retry-after": "1" } }
        : n === 2
          ? { status: 500, body: { error: { message: "boom" } } }
          : { body: openai.text },
    );
    const s = fakeSleep();
    const provider = new OpenAICompatibleProvider({
      egress: loopbackEgress().egress,
      baseUrl: fake.baseUrl,
      auth: false,
      retry: { sleep: s.sleep, random: () => 0 },
    });
    const res = await provider.complete({ ...REQ, model: "local-model" }, { token: "t" });
    expect(res.stopReason).toBe("end_turn");
    expect(fake.seen).toHaveLength(3);
    expect(s.delays).toEqual([1000, 0]);
  });

  it("does not retry a 400 and keeps the server's error text", async () => {
    const fake = await start(() => ({ status: 400, body: openai.errorInvalid }));
    const provider = new OpenAICompatibleProvider({
      egress: loopbackEgress().egress,
      baseUrl: fake.baseUrl,
      auth: false,
      retry: sleeper(),
    });
    await expect(
      provider.complete({ ...REQ, model: "local-model" }, { token: "t" }),
    ).rejects.toMatchObject({
      kind: "invalid_request",
      message: expect.stringContaining("Invalid parameter: messages"),
    });
    expect(fake.seen).toHaveLength(1);
  });

  it("turns an unparseable tool call into an input the tool will reject, not a crash", async () => {
    const fake = await start(() => ({ body: openai.badArguments }));
    const provider = new OpenAICompatibleProvider({
      egress: loopbackEgress().egress,
      baseUrl: fake.baseUrl,
      auth: false,
    });
    const res = await provider.complete({ ...REQ, model: "local-model" }, { token: "t" });
    expect(res.stopReason).toBe("tool_use");
    expect(JSON.stringify(res.message.content)).toContain("__invalid_json_arguments");
  });

  it("reports a malformed server reply as bad_response", async () => {
    const fake = await start(() => ({ body: { model: "x", choices: [] } }));
    const provider = new OpenAICompatibleProvider({
      egress: loopbackEgress().egress,
      baseUrl: fake.baseUrl,
      auth: false,
    });
    await expect(provider.complete({ ...REQ, model: "m" }, { token: "t" })).rejects.toMatchObject({
      kind: "bad_response",
    });
  });
});

it("a Provider is just an id and a complete method", () => {
  const p: Provider = {
    id: "x",
    complete: async () => {
      throw new Error("unused");
    },
  };
  expect(p.id).toBe("x");
});
