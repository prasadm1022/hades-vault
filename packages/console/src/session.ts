/**
 * Launch keys, sessions and CSRF tokens. All in memory: a console restart ends every session,
 * which is the safe direction. Keys and ids are looked up by their SHA-256, so a lookup never
 * compares the secret itself; the CSRF token is compared in constant time.
 */
import { createHash, timingSafeEqual } from "node:crypto";

export interface Session {
  /** The cookie value. */
  readonly id: string;
  /** Bound to this session; every state-changing request must carry it. */
  readonly csrf: string;
  readonly createdAt: number;
  lastSeen: number;
  /** Wrong presence proofs so far. */
  failures: number;
}

export interface SessionOptions {
  now(): number;
  random(bytes: number): Buffer;
  idleMs: number;
  maxMs: number;
  launchTtlMs: number;
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const MAX_LAUNCH_KEYS = 16;
const MAX_SESSIONS = 32;

export class Sessions {
  private readonly launch = new Map<string, number>();
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly o: SessionOptions) {}

  /** A key good for one redemption, in the launch link only. */
  newLaunchKey(): string {
    this.prune();
    const key = this.o.random(32).toString("base64url");
    this.launch.set(sha(key), this.o.now() + this.o.launchTtlMs);
    // Oldest first: a map keeps insertion order.
    while (this.launch.size > MAX_LAUNCH_KEYS) {
      const oldest = this.launch.keys().next().value;
      if (oldest === undefined) break;
      this.launch.delete(oldest);
    }
    return key;
  }

  /** Spends the key (an expired or unknown key is spent too) and opens a session. */
  redeem(key: string): Session | undefined {
    this.prune();
    const h = sha(key);
    const expires = this.launch.get(h);
    this.launch.delete(h);
    if (expires === undefined || expires <= this.o.now()) return undefined;
    const now = this.o.now();
    const session: Session = {
      id: this.o.random(32).toString("base64url"),
      csrf: this.o.random(32).toString("base64url"),
      createdAt: now,
      lastSeen: now,
      failures: 0,
    };
    this.sessions.set(sha(session.id), session);
    while (this.sessions.size > MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    return session;
  }

  /** The live session for a cookie value, with its idle clock reset. */
  get(id: string | undefined): Session | undefined {
    if (!id) return undefined;
    const s = this.sessions.get(sha(id));
    if (!s) return undefined;
    const now = this.o.now();
    if (now - s.lastSeen > this.o.idleMs || now - s.createdAt > this.o.maxMs) {
      this.sessions.delete(sha(id));
      return undefined;
    }
    s.lastSeen = now;
    return s;
  }

  drop(id: string): void {
    this.sessions.delete(sha(id));
  }

  csrfOk(session: Session, token: string | null | undefined): boolean {
    if (typeof token !== "string") return false;
    const a = Buffer.from(token, "utf8");
    const b = Buffer.from(session.csrf, "utf8");
    // Lengths are public (fixed by the token format); the content compare is constant time.
    return a.length === b.length && timingSafeEqual(a, b);
  }

  size(): number {
    this.prune();
    return this.sessions.size;
  }

  private prune(): void {
    const now = this.o.now();
    for (const [h, exp] of this.launch) if (exp <= now) this.launch.delete(h);
    for (const [h, s] of this.sessions) {
      if (now - s.lastSeen > this.o.idleMs || now - s.createdAt > this.o.maxMs) {
        this.sessions.delete(h);
      }
    }
  }
}
