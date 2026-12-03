/**
 * Secret store. Agents see only handles (`hv-secret://<path>`); values leave this class only
 * through `resolveForHost`, which is for vaultd's egress broker and nothing else.
 *
 * At rest each secret is one sealed payload `{ v, path, value, hosts, description, version }`
 * (AES-GCM under the secrets domain key, AAD = secrets.payload.<id>.<version>). Host bindings and
 * the path live inside the seal. `version` counts every change to the record, a rotation or a
 * change of host binding, and it is part of the AAD. So someone who can write the SQLite file but
 * has no key cannot widen the allowed hosts, move a value to another name, swap two secrets or
 * put an OLDER payload back over a newer one: each fails authentication. Only the path, version
 * and timestamps are plaintext columns; the timestamps are not checked and decide nothing.
 *
 * The seal alone cannot stop an older ROW (payload and `version` column restored together, say
 * from a backup): that pair is authentic. Two things cover it:
 * - Every put, rotate, bind and delete writes the row id and the new version to the audit log in
 *   the same transaction, and opening a row checks the log does not hold a HIGHER version of that
 *   row, or its deletion. A rolled-back row then fails closed (INTEGRITY) while the audit entries
 *   are intact. The check is an indexed lookup, not `verifyChain`: it trusts the audit rows it
 *   reads apart from requiring each to authenticate.
 * - Rolling the audit entries back too, or the whole database file to one older snapshot, leaves
 *   a consistent older state. Nothing in the file alone shows it; only an audit anchor kept
 *   elsewhere does (`AuditLog.verifyChain({ anchor })`, `latestAnchor()`).
 *
 * Every access is audited in the same transaction as the access itself, and an audit failure
 * aborts the access (no value is returned without a record). Audit data never holds a value.
 */
import { SecretHandle, newId } from "@hades/schemas";
import type { Db, Migration } from "./db";
import { VaultError, isVaultError } from "./errors";
import { FieldCipher, type FieldRef } from "./fields";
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
/**
 * Payload format. 2 puts the version in the AAD. Format 1 (AAD = secrets.payload.<id>, no
 * version) was never migrated: pre-release, so no vault in the wild holds one, and a stored v1
 * payload fails authentication and is refused rather than read.
 */
const PAYLOAD_FORMAT = 2;
/** Audit actions that record a row's id and version, newest of which is what a row is checked against. */
const RECORDING_ACTIONS = ["secret.create", "secret.rotate", "secret.bind", "secret.delete"];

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
  /** Counts every change to the record: a rotation and a change of host binding each add one. */
  version: number;
  createdAt: string;
  /** When the value was last rotated. A change of host binding does not move it. */
  rotatedAt: string;
}

export interface AccessContext {
  /** Who is asking, recorded in the audit log (for example "vaultd:egress" or "user"). */
  actor: string;
}

interface Payload {
  v: typeof PAYLOAD_FORMAT;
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

  /**
   * Registers the sink and feeds it every value currently stored (used by the scrubber). Opening
   * the vault runs this, so a row that fails any check below makes the whole vault refuse to open.
   */
  attachSink(sink: SecretValueSink): void {
    this.#sink = sink;
    // One transaction, so the rows and the audit entries they are checked against are one
    // snapshot even if a second process writes meanwhile.
    this.#db.transaction(() => {
      for (const row of this.#db.all<SecretRow & Record<string, unknown>>(
        "SELECT * FROM secrets",
      )) {
        sink.track(row.id, this.#open(row as SecretRow).value);
      }
    });
  }

  /**
   * What the payload is authenticated against. The version is in it, so a payload sealed at an
   * older version of this row is a different message and fails to decrypt. (Row ids are random
   * and never reused, so the id half cannot collide with another row's.)
   */
  #ref(id: string, version: number): FieldRef {
    return { table: "secrets", column: "payload", rowId: `${id}.${version}` };
  }

  #seal(id: string, p: Payload): Buffer {
    return this.#fields.encryptJson(this.#ref(id, p.version), p);
  }

  /**
   * Decrypts a row and fails closed (INTEGRITY) unless: the payload authenticates for exactly the
   * id and version the row claims, it is format 2, its sealed path and version agree with the
   * plaintext columns, and the audit log has not recorded a higher version of this row or its
   * deletion (a rolled-back row, see the header). LOCKED passes through untouched.
   */
  #open(row: SecretRow): Payload {
    const version = Number(row.version);
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new VaultError("INTEGRITY", "secret record has an invalid version");
    }
    let p: Payload;
    try {
      p = this.#fields.decryptJson<Payload>(this.#ref(row.id, version), row.payload);
    } catch (e) {
      if (isVaultError(e, "INTEGRITY")) {
        // Fixed text: says what an operator can do about it, never what was inside.
        throw new VaultError(
          "INTEGRITY",
          "secret record failed authentication: it was edited, an older copy was put back, or it was sealed by an older build and must be created again",
        );
      }
      throw e;
    }
    if (
      typeof p !== "object" ||
      p === null ||
      p.v !== PAYLOAD_FORMAT ||
      p.path !== row.path ||
      p.version !== version
    ) {
      throw new VaultError("INTEGRITY", "secret record does not match its sealed payload");
    }
    const recorded = this.#recorded(row);
    if (recorded !== undefined && (recorded === "deleted" || recorded > version)) {
      throw new VaultError(
        "INTEGRITY",
        "secret record is older than the audit log says: it was rolled back, or restored after it was deleted",
      );
    }
    return p;
  }

  /**
   * The newest thing the audit log says about this row: the highest version it was written at
   * (the log only grows, so the newest entry is the highest), or "deleted". Entries are matched on
   * the row id, not just the subject, because the scrubber can rewrite a path that looks like a
   * credential (an AWS access key id, say) and then unrelated secrets share one subject.
   * Undefined when the log has nothing for this row, which accepts it: the check is a tripwire
   * for a row restored under intact audit entries, and edited or missing entries are what
   * `verifyChain` is for.
   */
  #recorded(row: SecretRow): number | "deleted" | undefined {
    return this.#audit.newestForSubject(
      `${HANDLE_PREFIX}${row.path}`,
      RECORDING_ACTIONS,
      ({ action, data }) => {
        if (data.id !== row.id) return undefined;
        if (action === "secret.delete") return "deleted";
        const v = data.version;
        return typeof v === "number" && Number.isSafeInteger(v) ? v : undefined;
      },
    );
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
      const payload: Payload = {
        v: PAYLOAD_FORMAT,
        path,
        value,
        hosts,
        description,
        version: 1,
      };
      this.#db.run(
        "INSERT INTO secrets (id, path, payload, version, created_at, rotated_at) VALUES (?, ?, ?, 1, ?, ?)",
        id,
        path,
        this.#seal(id, payload),
        ts,
        ts,
      );
      // The id is what later opens of this row are checked against (see #recorded).
      this.#record(ctx, "secret.create", path, { outcome: "created", id, version: 1, hosts });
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
      this.#record(ctx, "secret.rotate", path, { outcome: "rotated", id: row.id, version });
      return { id: row.id, meta: this.#meta({ ...row, version, rotated_at: ts }, next) };
    });
    if (!out) throw new VaultError("NOT_FOUND", "no such secret");
    this.#sink?.track(out.id, value);
    return out.meta;
  }

  /**
   * Sets or clears (null) the hosts a secret may be sent to. Bumps the version, in the sealed
   * payload and the column in one transaction: a re-seal that kept the version would leave the
   * payload it replaced valid under the same AAD, and putting it back would undo a narrowing
   * (F17). `rotatedAt` stays: the value did not change.
   */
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
      const version = Number(row.version) + 1;
      const next: Payload = { ...this.#open(row), hosts: bound, version };
      this.#db.run(
        "UPDATE secrets SET payload = ?, version = ? WHERE id = ?",
        this.#seal(row.id, next),
        version,
        row.id,
      );
      this.#record(ctx, "secret.bind", path, {
        outcome: "updated",
        id: row.id,
        version,
        hosts: bound,
      });
      return this.#meta({ ...row, version }, next);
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
      // Recording the id lets a later open refuse this row if it is restored (see #recorded).
      this.#record(ctx, "secret.delete", path, { outcome: "deleted", id: row.id });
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
