/**
 * Step-up presence check: reserved approvals, taint clearing and kill-switch reset need a fresh
 * proof that the human is there. Two methods: passphrase re-entry (checked by an injected
 * verifier, normally the vault keystore) and TOTP (RFC 6238).
 *
 * Failures are rate limited per subject and lock the subject out after repeated failures; while
 * locked out even a correct proof is refused, so guessing cannot continue in the background.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { ClockPort } from "@hades/schemas";
import { z } from "zod";

export const StepUpProof = z.discriminatedUnion("method", [
  z.object({ method: z.literal("passphrase"), passphrase: z.string().min(1).max(1024) }),
  z.object({ method: z.literal("totp"), code: z.string().regex(/^\d{6,8}$/) }),
]);
export type StepUpProof = z.infer<typeof StepUpProof>;

export type TotpAlgorithm = "sha1" | "sha256" | "sha512";

export interface TotpOptions {
  algorithm?: TotpAlgorithm;
  digits?: 6 | 8;
  stepSeconds?: number;
  t0?: number;
}

/** HOTP (RFC 4226) value for one counter. */
export function hotp(
  secret: Uint8Array,
  counter: bigint,
  algorithm: TotpAlgorithm = "sha1",
  digits = 6,
): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(counter);
  const mac = createHmac(algorithm, secret).update(msg).digest();
  const offset = (mac[mac.length - 1] as number) & 0x0f;
  const bin =
    (((mac[offset] as number) & 0x7f) << 24) |
    ((mac[offset + 1] as number) << 16) |
    ((mac[offset + 2] as number) << 8) |
    (mac[offset + 3] as number);
  return (bin % 10 ** digits).toString().padStart(digits, "0");
}

export const totpCounter = (unixSeconds: number, stepSeconds = 30, t0 = 0): bigint =>
  BigInt(Math.floor((unixSeconds - t0) / stepSeconds));

/** TOTP (RFC 6238) code at a given time. */
export function totp(secret: Uint8Array, unixSeconds: number, opts: TotpOptions = {}): string {
  return hotp(
    secret,
    totpCounter(unixSeconds, opts.stepSeconds, opts.t0),
    opts.algorithm,
    opts.digits,
  );
}

/** Constant-time comparison of two short codes; length mismatch is folded into the result. */
export function constantTimeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  const len = Math.max(ba.length, bb.length, 1);
  const pa = Buffer.alloc(len);
  const pb = Buffer.alloc(len);
  ba.copy(pa);
  bb.copy(pb);
  return timingSafeEqual(pa, pb) && ba.length === bb.length;
}

/**
 * Check a code against the window [-window, +window] steps. Every candidate is compared, with no
 * early exit, so timing does not reveal which step matched. Returns the matched counter.
 */
export function verifyTotp(
  secret: Uint8Array,
  code: string,
  unixSeconds: number,
  opts: TotpOptions & { window?: number } = {},
): bigint | undefined {
  const window = opts.window ?? 1;
  const now = totpCounter(unixSeconds, opts.stepSeconds, opts.t0);
  let matched: bigint | undefined;
  for (let i = -window; i <= window; i++) {
    const c = now + BigInt(i);
    if (c < 0n) continue;
    const ok = constantTimeEqual(hotp(secret, c, opts.algorithm, opts.digits), code);
    if (ok && matched === undefined) matched = c;
  }
  return matched;
}

export type StepUpResult =
  { ok: true } | { ok: false; reason: "invalid" | "locked" | "rate-limited" | "unavailable" };

export interface PresenceVerifier {
  verify(subject: string, proof: unknown): Promise<StepUpResult>;
}

export interface StepUpOptions {
  clock: ClockPort;
  /** Checks a passphrase for a subject; normally the vault keystore. Should be constant-time. */
  verifyPassphrase?: (subject: string, passphrase: string) => Promise<boolean>;
  /** TOTP shared secret for a subject, if it has enrolled. */
  totpSecret?: (subject: string) => Promise<Uint8Array | undefined>;
  totp?: TotpOptions;
  /** Consecutive failures before lockout. Default 5. */
  maxFailures?: number;
  /** Lockout length in ms. Default 15 minutes. */
  lockoutMs?: number;
  /** Attempts allowed per rate window. Default 10 per minute. */
  maxAttemptsPerWindow?: number;
  rateWindowMs?: number;
}

interface SubjectState {
  failures: number;
  lockedUntil: number;
  attempts: number[];
  lastTotpCounter: bigint;
}

/**
 * Presence verifier with rate limiting and lockout. State is in memory: a vaultd restart resets
 * counters (documented gap; the persistent store arrives with HV-026).
 */
export class StepUpVerifier implements PresenceVerifier {
  private readonly state = new Map<string, SubjectState>();
  private readonly maxFailures: number;
  private readonly lockoutMs: number;
  private readonly maxAttempts: number;
  private readonly windowMs: number;

  constructor(private readonly opts: StepUpOptions) {
    this.maxFailures = opts.maxFailures ?? 5;
    this.lockoutMs = opts.lockoutMs ?? 15 * 60_000;
    this.maxAttempts = opts.maxAttemptsPerWindow ?? 10;
    this.windowMs = opts.rateWindowMs ?? 60_000;
  }

  private get(subject: string): SubjectState {
    let s = this.state.get(subject);
    if (!s) {
      s = { failures: 0, lockedUntil: 0, attempts: [], lastTotpCounter: -1n };
      this.state.set(subject, s);
    }
    return s;
  }

  isLocked(subject: string): boolean {
    return this.get(subject).lockedUntil > this.opts.clock.now().getTime();
  }

  async verify(subject: string, proof: unknown): Promise<StepUpResult> {
    const now = this.opts.clock.now().getTime();
    const s = this.get(subject);
    if (s.lockedUntil > now) return { ok: false, reason: "locked" };
    s.attempts = s.attempts.filter((t) => now - t < this.windowMs);
    if (s.attempts.length >= this.maxAttempts) return { ok: false, reason: "rate-limited" };
    s.attempts.push(now);

    const parsed = StepUpProof.safeParse(proof);
    let ok = false;
    if (parsed.success) {
      try {
        ok = await this.check(subject, parsed.data, s, now);
      } catch {
        ok = false;
      }
    }
    if (ok) {
      s.failures = 0;
      return { ok: true };
    }
    s.failures += 1;
    if (s.failures >= this.maxFailures) {
      s.lockedUntil = now + this.lockoutMs;
      s.failures = 0;
      return { ok: false, reason: "locked" };
    }
    return { ok: false, reason: "invalid" };
  }

  private async check(
    subject: string,
    proof: StepUpProof,
    s: SubjectState,
    now: number,
  ): Promise<boolean> {
    if (proof.method === "passphrase") {
      if (!this.opts.verifyPassphrase) return false;
      return (await this.opts.verifyPassphrase(subject, proof.passphrase)) === true;
    }
    if (!this.opts.totpSecret) return false;
    const secret = await this.opts.totpSecret(subject);
    if (!secret) return false;
    const matched = verifyTotp(secret, proof.code, Math.floor(now / 1000), this.opts.totp);
    // Each code is single use: a code at or before the last accepted step is a replay.
    if (matched === undefined || matched <= s.lastTotpCounter) return false;
    s.lastTotpCounter = matched;
    return true;
  }
}
