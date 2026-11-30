/**
 * Secret store. Agents see only handles (`hv-secret://<path>`); values leave this class only
 * through `resolveForHost`, which is for vaultd's egress broker and nothing else.
 *
 * At rest each secret is one sealed payload `{ path, value, hosts, description, version }`
 * (AES-GCM under the secrets domain key, AAD = secrets.payload.<id>). Host bindings and the
 * path live inside the seal, so someone with file access cannot widen the allowed hosts, move a
 * value to another name, or swap two secrets without failing authentication. Only the path,
 * version and timestamps are plaintext columns.
 *
 * Every access is audited in the same transaction as the access itself, and an audit failure
 * aborts the access (no value is returned without a record). Audit data never holds a value.
 */
import { SecretHandle, newId } from "@hades/schemas";
import type { Db, Migration } from "./db";
import { VaultError, isVaultError } from "./errors";
import { FieldCipher } from "./fields";
import type { AuditLog } from "./audit";
import type { KeyRing } from "./keystore";

export const SECRET_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "secrets",
    up: `CREATE TABLE secrets (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      payload BLOB NOT NULL,
      version INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      rotated_at TEXT NOT NULL
    ) STRICT`,
  },
];

export const MIN_SECRET_LENGTH = 8;
export const MAX_SECRET_LENGTH = 32 * 1024;
const MAX_HANDLE_PATH = 200;
const MAX_HOSTS = 32;
const HANDLE_PREFIX = "hv-secret://";

/** What the scrubber registers: every value the vault holds, so it can be redacted anywhere. */
export interface SecretValueSink {
  track(id: string, value: string): void;
  untrack(id: string): void;
}

export interface SecretMeta {
  handle: string;
  path: string;
  description?: string;
  /** Hosts the value may be sent to; null means unbound. */
  hosts: string[] | null;
  version: number;
  createdAt: string;
  rotatedAt: string;
}

export interface AccessContext {
  /** Who is asking, recorded in the audit log (for example "vaultd:egress" or "user"). */
  actor: string;
}

interface Payload {
  v: 1;
  path: string;
  value: string;
  hosts: string[] | null;
  description: string | null;
  version: number;
}

interface SecretRow {
  id: string;
  path: string;
  payload: Uint8Array;
  version: number;
  created_at: string;
  rotated_at: string;
}

export function secretHandle(path: string): string {
  return `${HANDLE_PREFIX}${normalizePath(path)}`;
}

/** Accepts a bare path or a full handle; returns the validated path. */
export function secretPath(handleOrPath: string): string {
  const path = handleOrPath.startsWith(HANDLE_PREFIX)
    ? handleOrPath.slice(HANDLE_PREFIX.length)
    : handleOrPath;
  return normalizePath(path);
}

function normalizePath(path: string): string {
  const parsed = SecretHandle.safeParse(`${HANDLE_PREFIX}${path}`);
  if (
    !parsed.success ||
    path.length > MAX_HANDLE_PATH ||
    path.split("/").some((seg) => /^\.+$/.test(seg))
  ) {
    throw new VaultError("INVALID", "secret path must be segments of [A-Za-z0-9._-] joined by /");
  }
  return path;
}

/** Canonical lowercase hostname (IDN to punycode, odd IPv4 forms to dotted quad). No ports. */
export function normalizeHost(input: string): string {
  const s = input.trim().toLowerCase().replace(/\.$/, "");
  if (s.length === 0 || s.length > 253 || /[\s/\\@:?#[\]%*]/.test(s)) {
    throw new VaultError("INVALID", "not a valid hostname");
  }
  let u: URL;
  try {
    u = new URL(`https://${s}`);
  } catch {
    throw new VaultError("INVALID", "not a valid hostname");
  }
  if (u.port !== "" || u.username !== "" || u.pathname !== "/" || u.hostname === "") {
    throw new VaultError("INVALID", "not a valid hostname");
  }
  return u.hostname;
}

/** `example.com` (exact) or `*.example.com` (any subdomain, not the apex). */
export function normalizeHostPattern(input: string): string {
  const s = input.trim().toLowerCase();
  if (s.startsWith("*.")) {
    const rest = normalizeHost(s.slice(2));
    if (!rest.includes(".")) throw new VaultError("INVALID", "wildcard host is too broad");
    return `*.${rest}`;
  }
  return normalizeHost(s);
}

export function hostMatches(pattern: string, host: string): boolean {
  if (pattern.startsWith("*."))
    return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
  return pattern === host;
}

function normalizeHosts(hosts: readonly string[] | null | undefined): string[] | null {
  if (hosts === null || hosts === undefined) return null;
  if (hosts.length === 0 || hosts.length > MAX_HOSTS) {
    throw new VaultError("INVALID", `hosts must list 1..${MAX_HOSTS} entries, or be omitted`);
  }
  return [...new Set(hosts.map(normalizeHostPattern))].sort();
}

function checkValue(value: string): void {
  if (typeof value !== "string" || value.length < MIN_SECRET_LENGTH) {
    // Short values would make exact-match redaction wreck ordinary text, so they are refused.
    throw new VaultError(
      "INVALID",
      `secret values must be at least ${MIN_SECRET_LENGTH} characters`,
    );
  }
  if (value.length > MAX_SECRET_LENGTH) {
    throw new VaultError(
      "INVALID",
      `secret values must be at most ${MAX_SECRET_LENGTH} characters`,
    );
  }
}

export interface SecretStoreOptions {
  db: Db;
  keys: KeyRing;
  audit: AuditLog;
  now?: () => Date;
  /** When true, a secret without a host binding cannot be resolved at all. */
  requireHostBinding?: boolean;
}

export class SecretStore {
  readonly #db: Db;
  readonly #fields: FieldCipher;
  readonly #audit: AuditLog;
  readonly #now: () => Date;
  readonly #requireBinding: boolean;
  #sink: SecretValueSink | undefined;

  constructor(opts: SecretStoreOptions) {
    this.#db = opts.db;
    this.#audit = opts.audit;
    this.#now = opts.now ?? (() => new Date());
    this.#requireBinding = opts.requireHostBinding ?? false;
    this.#fields = new FieldCipher(opts.keys, "secrets");
    opts.db.migrate("secrets", SECRET_MIGRATIONS);
  }

  /** Registers the sink and feeds it every value currently stored (used by the scrubber). */
  attachSink(sink: SecretValueSink): void {
    this.#sink = sink;
    for (const row of this.#db.all<SecretRow & Record<string, unknown>>("SELECT * FROM secrets")) {
      sink.track(row.id, this.#open(row as SecretRow).value);
    }
  }

  #seal(id: string, p: Payload): Buffer {
    return this.#fields.encryptJson({ table: "secrets", column: "payload", rowId: id }, p);
  }

  /** Decrypts and checks that the sealed path and version agree with the plaintext columns. */
  #open(row: SecretRow): Payload {
    const p = this.#fields.decryptJson<Payload>(
      { table: "secrets", column: "payload", rowId: row.id },
      row.payload,
    );
    if (p.v !== 1 || p.path !== row.path || p.version !== Number(row.version)) {
      throw new VaultError("INTEGRITY", "secret record does not match its sealed payload");
    }
    return p;
  }

  #meta(row: SecretRow, p: Payload): SecretMeta {
    return {
      handle: `${HANDLE_PREFIX}${row.path}`,
      path: row.path,
      ...(p.description === null ? {} : { description: p.description }),
      hosts: p.hosts === null ? null : [...p.hosts],
      version: Number(row.version),
      createdAt: row.created_at,
      rotatedAt: row.rotated_at,
    };
  }

  #row(path: string): SecretRow | undefined {
    return this.#db.get<SecretRow & Record<string, unknown>>(
      "SELECT * FROM secrets WHERE path = ?",
      path,
    ) as SecretRow | undefined;
  }

  #record(ctx: AccessContext, action: string, path: string, data: Record<string, unknown>): void {
    this.#audit.appendSync({ actor: ctx.actor, action, subject: `${HANDLE_PREFIX}${path}`, data });
  }

  /** Creates a secret. The returned metadata (never the value) carries its handle. */
  async put(
    name: string,
    value: string,
    opts: { hosts?: readonly string[]; description?: string } = {},
    ctx: AccessContext = { actor: "vault" },
  ): Promise<SecretMeta> {
    const path = secretPath(name);
    checkValue(value);
    const hosts = normalizeHosts(opts.hosts);
    const description = opts.description === undefined ? null : opts.description.slice(0, 500);
    const id = newId("sec", this.#now());
    const ts = this.#now().toISOString();
    const meta = this.#db.transaction((): SecretMeta | undefined => {
      if (this.#row(path)) {
        this.#record(ctx, "secret.create", path, { outcome: "exists" });
        return undefined;
      }
      const payload: Payload = { v: 1, path, value, hosts, description, version: 1 };
      this.#db.run(
        "INSERT INTO secrets (id, path, payload, version, created_at, rotated_at) VALUES (?, ?, ?, 1, ?, ?)",
        id,
        path,
        this.#seal(id, payload),
        ts,
        ts,
      );
      this.#record(ctx, "secret.create", path, { outcome: "created", version: 1, hosts });
      return this.#meta(
        { id, path, payload: new Uint8Array(), version: 1, created_at: ts, rotated_at: ts },
        payload,
      );
    });
    if (!meta) throw new VaultError("EXISTS", "a secret with this name already exists");
    this.#sink?.track(id, value);
    return meta;
  }

  /** Replaces the value, keeping the handle, id and host binding. Bumps the version. */
  async rotate(
    handle: string,
    value: string,
    ctx: AccessContext = { actor: "vault" },
  ): Promise<SecretMeta> {
    const path = secretPath(handle);
    checkValue(value);
    const ts = this.#now().toISOString();
    const out = this.#db.transaction(() => {
      const row = this.#row(path);
      if (!row) {
        this.#record(ctx, "secret.rotate", path, { outcome: "not-found" });
        return undefined;
      }
      const old = this.#open(row);
      const version = Number(row.version) + 1;
      const next: Payload = { ...old, value, version };
      this.#db.run(
        "UPDATE secrets SET payload = ?, version = ?, rotated_at = ? WHERE id = ?",
        this.#seal(row.id, next),
        version,
        ts,
        row.id,
      );
      this.#record(ctx, "secret.rotate", path, { outcome: "rotated", version });
      return { id: row.id, meta: this.#meta({ ...row, version, rotated_at: ts }, next) };
    });
    if (!out) throw new VaultError("NOT_FOUND", "no such secret");
    this.#sink?.track(out.id, value);
    return out.meta;
  }

  /** Sets or clears (null) the hosts a secret may be sent to. */
  async setHosts(
    handle: string,
    hosts: readonly string[] | null,
    ctx: AccessContext = { actor: "vault" },
  ): Promise<SecretMeta> {
    const path = secretPath(handle);
    const bound = normalizeHosts(hosts);
    const out = this.#db.transaction(() => {
      const row = this.#row(path);
      if (!row) {
        this.#record(ctx, "secret.bind", path, { outcome: "not-found" });
        return undefined;
      }
      const next: Payload = { ...this.#open(row), hosts: bound };
      this.#db.run("UPDATE secrets SET payload = ? WHERE id = ?", this.#seal(row.id, next), row.id);
      this.#record(ctx, "secret.bind", path, { outcome: "updated", hosts: bound });
      return this.#meta(row, next);
    });
    if (!out) throw new VaultError("NOT_FOUND", "no such secret");
    return out;
  }

  async delete(handle: string, ctx: AccessContext = { actor: "vault" }): Promise<void> {
    const path = secretPath(handle);
    const id = this.#db.transaction(() => {
      const row = this.#row(path);
      if (!row) {
        this.#record(ctx, "secret.delete", path, { outcome: "not-found" });
        return undefined;
      }
      this.#db.run("DELETE FROM secrets WHERE id = ?", row.id);
      this.#record(ctx, "secret.delete", path, { outcome: "deleted" });
      return row.id;
    });
    if (id === undefined) throw new VaultError("NOT_FOUND", "no such secret");
    this.#sink?.untrack(id);
  }

  /** Metadata only. Never a value. */
  async list(
    opts: { prefix?: string } = {},
    ctx: AccessContext = { actor: "vault" },
  ): Promise<SecretMeta[]> {
    const prefix = opts.prefix ?? "";
    return this.#db.transaction(() => {
      const rows = this.#db
        .all<SecretRow & Record<string, unknown>>("SELECT * FROM secrets ORDER BY path")
        .filter((r) => r.path.startsWith(prefix)) as SecretRow[];
      const metas = rows.map((r) => this.#meta(r, this.#open(r)));
      this.#audit.appendSync({
        actor: ctx.actor,
        action: "secret.list",
        data: { count: metas.length, prefix: prefix === "" ? null : prefix },
      });
      return metas;
    });
  }

  /** Metadata only. Never a value. */
  async getMetadata(
    handle: string,
    ctx: AccessContext = { actor: "vault" },
  ): Promise<SecretMeta | undefined> {
    const path = secretPath(handle);
    return this.#db.transaction(() => {
      const row = this.#row(path);
      this.#record(ctx, "secret.metadata", path, { found: row !== undefined });
      return row ? this.#meta(row, this.#open(row)) : undefined;
    });
  }

  /**
   * FOR VAULTD ONLY (the egress broker). Returns the plaintext value if `host` is one the secret
   * is bound to. Allowed, denied and missing lookups are all audited; the value never is.
   * The returned string cannot be wiped from memory; callers should drop it right after use.
   */
  async resolveForHost(
    handle: string,
    host: string,
    ctx: AccessContext & { purpose?: string },
  ): Promise<string> {
    const path = secretPath(handle);
    const purpose = ctx.purpose?.slice(0, 128);
    const outcome = this.#db.transaction((): { value: string } | { error: VaultError } => {
      const deny = (outcome: string, extra: Record<string, unknown>, error: VaultError) => {
        this.#record(ctx, "secret.resolve", path, {
          outcome,
          host: String(host).slice(0, 253),
          purpose,
          ...extra,
        });
        return { error };
      };
      const row = this.#row(path);
      if (!row) return deny("not-found", {}, new VaultError("NOT_FOUND", "no such secret"));
      let payload: Payload;
      try {
        payload = this.#open(row);
      } catch (e) {
        if (isVaultError(e, "INTEGRITY")) return deny("integrity-failure", {}, e);
        throw e;
      }
      let normalized: string;
      try {
        normalized = normalizeHost(host);
      } catch (e) {
        return deny("invalid-host", { version: payload.version }, e as VaultError);
      }
      const allowed =
        payload.hosts === null
          ? !this.#requireBinding
          : payload.hosts.some((p) => hostMatches(p, normalized));
      if (!allowed) {
        return deny(
          payload.hosts === null ? "unbound-refused" : "denied",
          { version: payload.version, host: normalized },
          new VaultError("HOST_NOT_ALLOWED", "this secret may not be sent to that host"),
        );
      }
      this.#record(ctx, "secret.resolve", path, {
        outcome: "allowed",
        host: normalized,
        purpose,
        version: payload.version,
      });
      return { value: payload.value };
    });
    if ("error" in outcome) throw outcome.error;
    return outcome.value;
  }
}
