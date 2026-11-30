/**
 * Single-use receipts bound to `hashArgs(tool, args)`, signed with HMAC-SHA256 under a key only
 * vaultd holds. Receipts never leave vaultd in a form the runtime can present back: the gateway
 * mints and consumes them itself, and the consume step is what makes them single use.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  ActionClass,
  canonicalJson,
  hashArgs,
  Receipt,
  type AuditPort,
  type ClockPort,
  type IdPort,
} from "@hades/schemas";
import { ReceiptError } from "./errors";
import { Mutex, type Store } from "./store";

export interface ReceiptBookOptions {
  store: Store;
  clock: ClockPort;
  ids: IdPort;
  audit: AuditPort;
  /** HMAC key, at least 32 bytes. Random per process when omitted. */
  key?: Uint8Array;
  /** Receipt lifetime. Default 5 minutes. */
  ttlMs?: number;
}

const signable = (r: Receipt): string => {
  const { signature: _s, usedAt: _u, ...rest } = r;
  return canonicalJson(rest);
};

export class ReceiptBook {
  private readonly key: Buffer;
  private readonly ttlMs: number;
  private readonly lock = new Mutex();

  constructor(private readonly opts: ReceiptBookOptions) {
    this.key = Buffer.from(opts.key ?? randomBytes(32));
    if (this.key.length < 32) throw new TypeError("receipts: key must be at least 32 bytes");
    this.ttlMs = opts.ttlMs ?? 5 * 60_000;
  }

  private sign(r: Receipt): string {
    return createHmac("sha256", this.key).update(signable(r)).digest("base64url");
  }

  async mint(input: {
    tool: string;
    args: unknown;
    actionClass: ActionClass;
    cardId?: string;
  }): Promise<Receipt> {
    const now = this.opts.clock.now();
    const unsigned: Receipt = {
      id: this.opts.ids.next("rcpt"),
      ...(input.cardId !== undefined ? { cardId: input.cardId } : {}),
      tool: input.tool,
      argsHash: hashArgs(input.tool, input.args),
      actionClass: ActionClass.parse(input.actionClass),
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.ttlMs).toISOString(),
      signature: "",
    };
    const receipt = Receipt.parse({ ...unsigned, signature: this.sign(unsigned) });
    await this.opts.store.put(`receipts/${receipt.id}`, receipt);
    await this.opts.audit.append({
      actor: "vaultd",
      action: "receipt.minted",
      subject: receipt.id,
      data: {
        receiptId: receipt.id,
        cardId: receipt.cardId,
        tool: receipt.tool,
        argsHash: receipt.argsHash,
        class: receipt.actionClass,
      },
    });
    return receipt;
  }

  /**
   * Consume a receipt for this exact tool and args. Refused when the signature is wrong, the
   * receipt is unknown, already used, expired, or bound to a different tool or arguments.
   */
  async consume(receipt: Receipt, tool: string, args: unknown): Promise<Receipt> {
    return this.lock.run(async () => {
      const parsed = Receipt.safeParse(receipt);
      if (!parsed.success) throw new ReceiptError("malformed receipt");
      const r = parsed.data;
      const expected = Buffer.from(this.sign(r));
      const given = Buffer.from(r.signature);
      if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
        await this.refuse(r.id, "bad signature");
      }
      const stored = await this.opts.store.get<Receipt>(`receipts/${r.id}`);
      if (!stored) await this.refuse(r.id, "unknown receipt");
      const s = stored as Receipt;
      if (s.usedAt !== undefined) await this.refuse(r.id, "receipt already used");
      if (s.signature !== r.signature) await this.refuse(r.id, "receipt does not match the record");
      if (Date.parse(s.expiresAt) <= this.opts.clock.now().getTime())
        await this.refuse(r.id, "receipt expired");
      if (s.tool !== tool) await this.refuse(r.id, "receipt is for a different tool");
      if (s.argsHash !== hashArgs(tool, args))
        await this.refuse(r.id, "receipt is for different arguments");
      const used: Receipt = { ...s, usedAt: this.opts.clock.now().toISOString() };
      await this.opts.store.put(`receipts/${r.id}`, used);
      await this.opts.audit.append({
        actor: "vaultd",
        action: "receipt.consumed",
        subject: r.id,
        data: {
          receiptId: r.id,
          cardId: s.cardId,
          tool: s.tool,
          argsHash: s.argsHash,
          class: s.actionClass,
        },
      });
      return used;
    });
  }

  private async refuse(id: string, reason: string): Promise<never> {
    await this.opts.audit.append({
      actor: "vaultd",
      action: "receipt.refused",
      subject: id,
      data: { receiptId: id, reason },
    });
    throw new ReceiptError(reason);
  }
}
