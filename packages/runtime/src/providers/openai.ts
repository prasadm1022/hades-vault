import type { ProviderRequest, ProviderResponse } from "@hades/schemas";
import { requestToOpenAI, responseFromOpenAI } from "../convert/openai";
import { ToolNameCodec } from "../convert/toolnames";
import type { Provider, ProviderCallOptions } from "../provider";
import { type HttpProviderOptions, badResponse, postJson } from "./http";

/**
 * Any OpenAI-compatible chat-completions endpoint. `baseUrl` includes the version prefix, e.g.
 * "https://api.openai.com/v1" or "http://127.0.0.1:8000/v1" for a self-hosted specialist.
 * Set `auth: false` for local servers that need no key.
 */
export class OpenAICompatibleProvider implements Provider {
  readonly id: string;
  private readonly o: HttpProviderOptions & { auth?: boolean };

  constructor(opts: HttpProviderOptions & { id?: string; auth?: boolean }) {
    this.id = opts.id ?? "openai";
    this.o = opts;
  }

  async complete(req: ProviderRequest, opts: ProviderCallOptions): Promise<ProviderResponse> {
    const base = (this.o.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    const raw = await postJson({
      providerId: this.id,
      egress: this.o.egress,
      url: `${base}/chat/completions`,
      body: requestToOpenAI(req),
      headers: { ...this.o.headers },
      ...(this.o.auth === false
        ? {}
        : {
            auth: {
              handle: this.o.secretHandle ?? `hv-secret://llm/${this.id}`,
              scheme: "bearer" as const,
            },
          }),
      token: opts.token,
      ...(this.o.timeoutMs ? { timeoutMs: this.o.timeoutMs } : {}),
      ...(this.o.retry ? { retry: this.o.retry } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    try {
      return responseFromOpenAI(raw, ToolNameCodec.forTools(req.tools));
    } catch (e) {
      throw badResponse(this.id, e);
    }
  }
}
