/**
 * Step-up presence check: reserved approvals, taint clearing and kill-switch reset need a fresh
 * proof that the human is there. Two methods: passphrase re-entry (checked by an injected
 * verifier, normally the vault keystore) and TOTP (RFC 6238).
 *
 * Failures are rate limited per subject and lock the subject out after repeated failures; while
 * locked out even a correct proof is refused, so guessing cannot continue in the background.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { ClockPort } from "@hades/schemas";
import { z } from "zod";
import { Mutex, type Store } from "./store";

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
  /**
   * `factor` names the credential that proved presence: `totp:<hash of the secret>`,
   * `passphrase:<subject>` (a per-approver passphrase) or `passphrase:shared` (one secret for
   * everybody). A verifier that does not say is treated as shared. Two approvals of one card
   * count as two only when both the people and the factors differ (F4).
   */
  | { ok: true; factor?: string }
  | { ok: false; reason: "invalid" | "locked" | "rate-limited" | "unavailable" };

export interface PresenceVerifier {
  verify(subject: string, proof: unknown): Promise<StepUpResult>;
}

export interface StepUpOptions {
  clock: ClockPort;
  /** Checks a passphrase for a subject; normally the vault keystore. Should be constant-time. */
  verifyPassphrase?: (subject: string, passphrase: string) => Promise<boolean>;
  /**
   * Whose passphrase `verifyPassphrase` checks. `shared` (default, and what the vault keystore
   * is) is one secret that proves nobody in particular, so it can be the factor of only one
   * approval of a card. `per-approver` means each subject has a passphrase of their own.
   */
  passphraseScope?: "shared" | "per-approver";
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
  /**
   * The same limits across every subject, for the passphrase factor (F5). The vault passphrase is
   * one secret whatever name is typed beside it, so guessing it under a hundred names must meet
   * one limit. Defaults: 10 failures in a row lock every passphrase proof for `lockoutMs`, and at
   * most 20 attempts per rate window.
   */
  globalMaxFailures?: number;
  globalMaxAttemptsPerWindow?: number;
  /**
   * Keeps failure counts, lockouts, recent attempts and the last accepted TOTP step across a
   * restart, so crashing vaultd is not a way to reset a lockout or replay a code. Without it
   * the state lives in memory only.
   */
  store?: Store;
}

interface SubjectState {
  failures: number;
  lockedUntil: number;
  attempts: number[];
  lastTotpCounter: bigint;
}

/** What is persisted per subject. The TOTP step is a decimal string (JSON has no bigint). */
interface PersistedState {
  failures: number;
  lockedUntil: number;
  attempts: number[];
  lastTotpCounter: string;
}

const stateKey = (subject: string): string =>
  `stepup/${createHash("sha256").update(subject, "utf8").digest("hex")}`;

/** Where the limit that spans all subjects lives (one per factor; only the passphrase has one). */
const GLOBAL_PASSPHRASE = "stepup-global/passphrase";

/**
 * Presence verifier with rate limiting and lockout. Checks run one at a time, so a burst of
 * parallel guesses cannot all be judged against the same failure count. With a `store`, the
 * state survives a restart (a corrupt record fails closed as locked).
 */
export class StepUpVerifier implements PresenceVerifier {
  private readonly state = new Map<string, SubjectState>();
  private readonly lock = new Mutex();
  private readonly maxFailures: number;
  private readonly lockoutMs: number;
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly globalMaxFailures: number;
  private readonly globalMaxAttempts: number;

  constructor(private readonly opts: StepUpOptions) {
    this.maxFailures = opts.maxFailures ?? 5;
    this.lockoutMs = opts.lockoutMs ?? 15 * 60_000;
    this.maxAttempts = opts.maxAttemptsPerWindow ?? 10;
    this.windowMs = opts.rateWindowMs ?? 60_000;
    this.globalMaxFailures = opts.globalMaxFailures ?? 10;
    this.globalMaxAttempts = opts.globalMaxAttemptsPerWindow ?? 20;
  }

  private load(subject: string): Promise<SubjectState> {
    return this.loadAt(`s:${subject}`, stateKey(subject));
  }

  private async loadAt(mapKey: string, storeKey: string): Promise<SubjectState> {
    let s = this.state.get(mapKey);
    if (s) return s;
    s = { failures: 0, lockedUntil: 0, attempts: [], lastTotpCounter: -1n };
    const rec = await this.opts.store?.get<PersistedState>(storeKey);
    if (rec !== undefined) {
      const ok =
        typeof rec === "object" &&
        rec !== null &&
        Number.isInteger(rec.failures) &&
        Number.isFinite(rec.lockedUntil) &&
        Array.isArray(rec.attempts) &&
        rec.attempts.every((t) => Number.isFinite(t)) &&
        typeof rec.lastTotpCounter === "string" &&
        /^-?\d{1,30}$/.test(rec.lastTotpCounter);
      if (ok) {
        s = {
          failures: rec.failures,
          lockedUntil: rec.lockedUntil,
          attempts: rec.attempts,
          lastTotpCounter: BigInt(rec.lastTotpCounter),
        };
      } else {
        // An unreadable record is not a clean slate: lock the subject out for one lockout.
        s.lockedUntil = this.opts.clock.now().getTime() + this.lockoutMs;
      }
    }
    this.state.set(mapKey, s);
    return s;
  }

  private async save(storeKey: string, s: SubjectState): Promise<void> {
    await this.opts.store?.put(storeKey, {
      failures: s.failures,
      lockedUntil: s.lockedUntil,
      attempts: s.attempts,
      lastTotpCounter: s.lastTotpCounter.toString(),
    } satisfies PersistedState);
  }

  /** Whether the subject is locked out, as of the last check (state loaded in this process). */
  isLocked(subject: string): boolean {
    return (this.state.get(`s:${subject}`)?.lockedUntil ?? 0) > this.opts.clock.now().getTime();
  }

  /** Whether every passphrase proof is locked out, whoever asks (as of the last check). */
  isGloballyLocked(): boolean {
    return (
      (this.state.get(`g:${GLOBAL_PASSPHRASE}`)?.lockedUntil ?? 0) > this.opts.clock.now().getTime()
    );
  }

  async verify(subject: string, proof: unknown): Promise<StepUpResult> {
    return this.lock.run(async () => {
      const s = await this.load(subject);
      // A passphrase proof is also judged against the limit that spans all subjects.
      const g =
        StepUpProof.safeParse(proof).data?.method === "passphrase"
          ? await this.loadAt(`g:${GLOBAL_PASSPHRASE}`, GLOBAL_PASSPHRASE)
          : undefined;
      const snap = (x: SubjectState | undefined): string =>
        JSON.stringify(x && [x.failures, x.lockedUntil, x.attempts, String(x.lastTotpCounter)]);
      const before = [snap(s), snap(g)];
      const result = await this.check1(subject, proof, s, g);
      // Save before answering, so a crash cannot turn a failed guess into a free one.
      if (snap(s) !== before[0]) await this.save(stateKey(subject), s);
      if (g && snap(g) !== before[1]) await this.save(GLOBAL_PASSPHRASE, g);
      return result;
    });
  }

  private async check1(
    subject: string,
    proof: unknown,
    s: SubjectState,
    g: SubjectState | undefined,
  ): Promise<StepUpResult> {
    const now = this.opts.clock.now().getTime();
    if (s.lockedUntil > now || (g && g.lockedUntil > now)) return { ok: false, reason: "locked" };
    s.attempts = s.attempts.filter((t) => now - t < this.windowMs);
    if (s.attempts.length >= this.maxAttempts) return { ok: false, reason: "rate-limited" };
    if (g) {
      g.attempts = g.attempts.filter((t) => now - t < this.windowMs);
      if (g.attempts.length >= this.globalMaxAttempts) return { ok: false, reason: "rate-limited" };
      g.attempts.push(now);
    }
    s.attempts.push(now);

    const parsed = StepUpProof.safeParse(proof);
    let factor: string | undefined;
    if (parsed.success) {
      try {
        factor = await this.check(subject, parsed.data, s, now);
      } catch {
        factor = undefined;
      }
    }
    if (factor !== undefined) {
      s.failures = 0;
      if (g) g.failures = 0;
      return { ok: true, factor };
    }
    s.failures += 1;
    if (g) {
      g.failures += 1;
      if (g.failures >= this.globalMaxFailures) {
        g.lockedUntil = now + this.lockoutMs;
        g.failures = 0;
        return { ok: false, reason: "locked" };
      }
    }
    if (s.failures >= this.maxFailures) {
      s.lockedUntil = now + this.lockoutMs;
      s.failures = 0;
      return { ok: false, reason: "locked" };
    }
    return { ok: false, reason: "invalid" };
  }

  /** The factor that proved presence, or undefined when the proof is wrong. */
  private async check(
    subject: string,
    proof: StepUpProof,
    s: SubjectState,
    now: number,
  ): Promise<string | undefined> {
    if (proof.method === "passphrase") {
      if (!this.opts.verifyPassphrase) return undefined;
      if ((await this.opts.verifyPassphrase(subject, proof.passphrase)) !== true) return undefined;
      return this.opts.passphraseScope === "per-approver"
        ? `passphrase:${subject}`
        : "passphrase:shared";
    }
    if (!this.opts.totpSecret) return undefined;
    const secret = await this.opts.totpSecret(subject);
    if (!secret) return undefined;
    const matched = verifyTotp(secret, proof.code, Math.floor(now / 1000), this.opts.totp);
    // Each code is single use: a code at or before the last accepted step is a replay.
    if (matched === undefined || matched <= s.lastTotpCounter) return undefined;
    s.lastTotpCounter = matched;
    // Named by the secret, not the subject: two names enrolled with one secret are one factor.
    return `totp:${createHash("sha256")
      .update("hades-vault/totp-factor/v1\0")
      .update(secret)
      .digest("hex")
      .slice(0, 16)}`;
  }
}
