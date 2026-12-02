/**
 * Capability tokens: `base64url(header).base64url(claims).base64url(signature)`, ed25519.
 *
 * - header `{alg:"EdDSA", typ:"hv-cap", kid, ep}`; any other alg or extra field is refused.
 *   `ep` is the kill-switch epoch at issue; the header is covered by the signature.
 * - claims validate against `CapabilityClaims` (strict: unknown fields are refused).
 * - Refused: malformed, oversized, tampered, wrong key/unknown kid, expired, not yet valid,
 *   revoked (jti denylist), issued before the last kill, and anything while the switch is on.
 *
 * Grants inside a token are only ever produced by `narrow(layers)` at issue, and the token is
 * signed by a key only vaultd holds, so an agent cannot edit its own policy.
 */
import { generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import {
  CapabilityClaims,
  Grant,
  Id,
  mergeTaint,
  RunBudget,
  Taint,
  type AuditPort,
  type ClockPort,
  type IdPort,
  type TokenIssuerPort,
  type TokenRequest,
} from "@hades/schemas";
import { z } from "zod";
import { GrantError, KillSwitchError, TokenError } from "./errors";
import { narrow } from "./grants";
import type { KillSwitch } from "./killswitch";
import type { Store } from "./store";

export interface SigningKey {
  kid: string;
  privateKey?: KeyObject;
  publicKey: KeyObject;
}

export function generateSigningKey(kid: string): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { kid, privateKey, publicKey };
}

export const MAX_TOKEN_BYTES = 64 * 1024;

const TokenHeader = z.strictObject({
  alg: z.literal("EdDSA"),
  typ: z.literal("hv-cap"),
  kid: z.string().min(1).max(64),
  ep: z.int().nonnegative(),
});
type TokenHeader = z.infer<typeof TokenHeader>;

const StrictClaims = CapabilityClaims.strict();

export const TokenRequestSchema = z.strictObject({
  runId: Id,
  employeeId: Id,
  ticketId: Id.optional(),
  layers: z.array(z.array(Grant)).min(1),
  budget: RunBudget.optional(),
  taint: Taint,
  ttlSeconds: z.int().positive(),
});

const B64URL_RE = /^[A-Za-z0-9_-]+$/;

const b64 = (buf: Uint8Array | string): string => Buffer.from(buf).toString("base64url");

function unb64(s: string): Buffer {
  if (!B64URL_RE.test(s)) throw new TokenError("malformed token");
  const buf = Buffer.from(s, "base64url");
  // Reject non-canonical encodings so one token has exactly one spelling.
  if (buf.toString("base64url") !== s) throw new TokenError("malformed token");
  return buf;
}

function parseJson(buf: Buffer): unknown {
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    throw new TokenError("malformed token");
  }
}

export interface TokenVerifier {
  verify(token: string): Promise<CapabilityClaims>;
}

export interface TokenServiceOptions {
  signingKey: SigningKey;
  /** Extra public keys still accepted for verification (key rotation). */
  verifyKeys?: SigningKey[];
  clock: ClockPort;
  ids: IdPort;
  store: Store;
  audit: AuditPort;
  killSwitch: KillSwitch;
  /** Upper bound on token lifetime. Default 24 h. */
  maxTtlSeconds?: number;
  /** Tolerated clock skew for `iat` in the future. Default 0. */
  skewSeconds?: number;
  /**
   * Taint already recorded for the work a token is for (its ticket, or its employee without a
   * ticket). Merged into every token, so a fresh run id or a "clean" request cannot launder it.
   */
  scopeTaint?: (w: { ticketId?: string | undefined; employeeId: string }) => Promise<Taint>;
}

export class TokenService implements TokenIssuerPort, TokenVerifier {
  private readonly keys = new Map<string, KeyObject>();
  private readonly maxTtl: number;
  private readonly skewMs: number;

  constructor(private readonly opts: TokenServiceOptions) {
    if (!opts.signingKey.privateKey) throw new TypeError("tokens: signing key needs a private key");
    for (const k of [opts.signingKey, ...(opts.verifyKeys ?? [])]) {
      if (k.publicKey.asymmetricKeyType !== "ed25519")
        throw new TypeError("tokens: keys must be ed25519");
      this.keys.set(k.kid, k.publicKey);
    }
    this.maxTtl = opts.maxTtlSeconds ?? 86_400;
    this.skewMs = (opts.skewSeconds ?? 0) * 1000;
  }

  async issue(req: TokenRequest): Promise<{ token: string; claims: CapabilityClaims }> {
    const parsed = TokenRequestSchema.safeParse(req);
    if (!parsed.success) throw new TokenError("invalid token request");
    const r = parsed.data;
    if (r.ttlSeconds > this.maxTtl) throw new TokenError("ttl exceeds the maximum");
    let epoch: number;
    try {
      epoch = await this.opts.killSwitch.assertLive();
    } catch (e) {
      await this.opts.audit.append({
        actor: "vaultd",
        action: "token.refused",
        subject: r.runId,
        data: { reason: "killed" },
      });
      throw e instanceof KillSwitchError ? e : new KillSwitchError("kill switch state unavailable");
    }
    let grants: Grant[];
    try {
      grants = narrow(r.layers);
    } catch (e) {
      throw e instanceof GrantError ? e : new GrantError("grant narrowing failed");
    }
    // Whatever taint was asked for, the work's own history is added: taint only ever rises here.
    const taint = this.opts.scopeTaint
      ? mergeTaint(
          r.taint,
          await this.opts.scopeTaint({ ticketId: r.ticketId, employeeId: r.employeeId }),
        )
      : r.taint;
    const now = this.opts.clock.now();
    const claims: CapabilityClaims = StrictClaims.parse({
      jti: this.opts.ids.next("tok"),
      sub: r.runId,
      employeeId: r.employeeId,
      ...(r.ticketId !== undefined ? { ticketId: r.ticketId } : {}),
      grants,
      budget: r.budget ?? {},
      taint,
      iat: now.toISOString(),
      exp: new Date(now.getTime() + r.ttlSeconds * 1000).toISOString(),
      kid: this.opts.signingKey.kid,
    });
    const header: TokenHeader = {
      alg: "EdDSA",
      typ: "hv-cap",
      kid: this.opts.signingKey.kid,
      ep: epoch,
    };
    const signingInput = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(claims))}`;
    const sig = sign(
      null,
      Buffer.from(signingInput, "ascii"),
      this.opts.signingKey.privateKey as KeyObject,
    );
    await this.opts.audit.append({
      actor: "vaultd",
      action: "token.issued",
      subject: claims.sub,
      data: {
        jti: claims.jti,
        employeeId: claims.employeeId,
        grants: claims.grants.length,
        exp: claims.exp,
        tainted: claims.taint.tainted,
      },
    });
    return { token: `${signingInput}.${b64(sig)}`, claims };
  }

  async revoke(jti: string): Promise<void> {
    if (!Id.safeParse(jti).success) throw new TokenError("invalid jti");
    await this.opts.store.put(`revoked/${jti}`, { at: this.opts.clock.now().toISOString() });
    await this.opts.audit.append({
      actor: "vaultd",
      action: "token.revoked",
      subject: jti,
      data: {},
    });
  }

  async killAll(reason: string): Promise<void> {
    await this.opts.killSwitch.killAll(reason);
  }

  /** Verify a token and return its claims, or throw TokenError/KillSwitchError. */
  async verify(token: string): Promise<CapabilityClaims> {
    if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_BYTES) {
      throw new TokenError("malformed token");
    }
    const parts = token.split(".");
    if (parts.length !== 3) throw new TokenError("malformed token");
    const [h, c, s] = parts as [string, string, string];
    const header = TokenHeader.safeParse(parseJson(unb64(h)));
    if (!header.success) throw new TokenError("unsupported token header");
    const key = this.keys.get(header.data.kid);
    if (!key) throw new TokenError("unknown signing key");
    const sig = unb64(s);
    let good: boolean;
    try {
      good = sig.length === 64 && verify(null, Buffer.from(`${h}.${c}`, "ascii"), key, sig);
    } catch {
      good = false;
    }
    if (!good) throw new TokenError("bad signature");
    const claimsR = StrictClaims.safeParse(parseJson(unb64(c)));
    if (!claimsR.success) throw new TokenError("invalid claims");
    const claims = claimsR.data;
    if (claims.kid !== header.data.kid) throw new TokenError("kid mismatch");
    const now = this.opts.clock.now().getTime();
    const iat = Date.parse(claims.iat);
    const exp = Date.parse(claims.exp);
    if (!Number.isFinite(iat) || !Number.isFinite(exp) || exp <= iat)
      throw new TokenError("invalid claims");
    if (iat - this.skewMs > now) throw new TokenError("token not yet valid");
    if (now >= exp) throw new TokenError("token expired");
    if ((await this.opts.store.get(`revoked/${claims.jti}`)) !== undefined)
      throw new TokenError("token revoked");
    const kill = await this.opts.killSwitch.state();
    if (kill.killed) throw new KillSwitchError("kill switch is engaged");
    if (header.data.ep !== kill.epoch) throw new TokenError("token predates the kill switch");
    return claims;
  }
}
