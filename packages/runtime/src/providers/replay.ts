import { z } from "zod";
import {
  ProviderRequest as ProviderRequestSchema,
  ProviderResponse as ProviderResponseSchema,
  type ProviderRequest,
  type ProviderResponse,
  canonicalJson,
  sha256Hex,
} from "@hades/schemas";
import type { Provider, ProviderCallOptions } from "../provider";

export const Recording = z.object({
  request: ProviderRequestSchema,
  response: ProviderResponseSchema,
});
export type Recording = z.infer<typeof Recording>;
export const RecordingFile = z.object({ version: z.literal(1), recordings: z.array(Recording) });

/** Requests are matched by the hash of their canonical JSON, so key order does not matter. */
export const requestKey = (req: ProviderRequest): string =>
  sha256Hex(canonicalJson(ProviderRequestSchema.parse(req)));

export class ReplayMissError extends Error {
  override readonly name = "ReplayMissError";
  constructor(
    readonly key: string,
    readonly request: ProviderRequest,
  ) {
    super(
      `replay: no recording for request ${key.slice(0, 12)} (model ${request.model}, ` +
        `${request.messages.length} messages). Re-record the fixture if the change is intended.`,
    );
  }
}

/**
 * Plays back recorded request/response pairs. Any request that was not recorded (or was recorded
 * fewer times than it is asked) throws ReplayMissError: replays never improvise.
 */
export class ReplayProvider implements Provider {
  readonly id: string;
  private readonly queues = new Map<string, ProviderResponse[]>();

  constructor(recordings: readonly Recording[], opts: { id?: string } = {}) {
    this.id = opts.id ?? "replay";
    for (const r of recordings) {
      const rec = Recording.parse(r);
      const k = requestKey(rec.request);
      const q = this.queues.get(k) ?? [];
      q.push(rec.response);
      this.queues.set(k, q);
    }
  }

  static fromJson(json: string, opts: { id?: string } = {}): ReplayProvider {
    return new ReplayProvider(RecordingFile.parse(JSON.parse(json)).recordings, opts);
  }

  /** Recordings never consumed; a test can assert this is zero. */
  get unused(): number {
    let n = 0;
    for (const q of this.queues.values()) n += q.length;
    return n;
  }

  async complete(req: ProviderRequest, _opts: ProviderCallOptions): Promise<ProviderResponse> {
    const k = requestKey(req);
    const next = this.queues.get(k)?.shift();
    if (!next) throw new ReplayMissError(k, req);
    return structuredClone(next);
  }
}

/** Wraps a live provider and records every successful exchange, to build replay fixtures. */
export class RecordingProvider implements Provider {
  readonly id: string;
  readonly recordings: Recording[] = [];

  constructor(private readonly inner: Provider) {
    this.id = inner.id;
  }

  async complete(req: ProviderRequest, opts: ProviderCallOptions): Promise<ProviderResponse> {
    const res = await this.inner.complete(req, opts);
    this.recordings.push({ request: structuredClone(req), response: structuredClone(res) });
    return res;
  }

  toJson(): string {
    return JSON.stringify({ version: 1, recordings: this.recordings }, null, 2);
  }
}
