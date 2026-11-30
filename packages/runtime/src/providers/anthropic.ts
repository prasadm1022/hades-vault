import type { ProviderRequest, ProviderResponse } from "@hades/schemas";
import { requestToAnthropic, responseFromAnthropic } from "../convert/anthropic";
import { ToolNameCodec } from "../convert/toolnames";
import type { Provider, ProviderCallOptions } from "../provider";
import { type HttpProviderOptions, badResponse, postJson } from "./http";

export const ANTHROPIC_VERSION = "2023-06-01";

/** Anthropic Messages API over the egress port. The key is attached by vaultd as `x-api-key`. */
export class AnthropicProvider implements Provider {
  readonly id: string;
  private readonly o: HttpProviderOptions;

  constructor(opts: HttpProviderOptions & { id?: string }) {
    this.id = opts.id ?? "anthropic";
    this.o = opts;
  }

  async complete(req: ProviderRequest, opts: ProviderCallOptions): Promise<ProviderResponse> {
    const base = (this.o.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
    const raw = await postJson({
      providerId: this.id,
      egress: this.o.egress,
      url: `${base}/v1/messages`,
      body: requestToAnthropic(req),
      headers: { "anthropic-version": ANTHROPIC_VERSION, ...this.o.headers },
      auth: {
        handle: this.o.secretHandle ?? `hv-secret://llm/${this.id}`,
        scheme: "header",
        header: "x-api-key",
      },
      token: opts.token,
      ...(this.o.timeoutMs ? { timeoutMs: this.o.timeoutMs } : {}),
      ...(this.o.retry ? { retry: this.o.retry } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    try {
      return responseFromAnthropic(raw, ToolNameCodec.forTools(req.tools));
    } catch (e) {
      throw badResponse(this.id, e);
    }
  }
}
