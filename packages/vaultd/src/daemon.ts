/**
 * Assembles the real vaultd on an unlocked `Vault`: the persistent store, the vault's audit log,
 * its scrubber and secret store, a presence check against the keystore, and the API server.
 * The process that calls this holds the keys; the agent runtime gets only an endpoint.
 *
 * Signing and receipt keys are generated per process and never written down, so a restart
 * invalidates every outstanding token and receipt (fail closed). Cards, taint, counters,
 * revocations and the kill switch persist in the vault's SQLite file and survive a restart.
 */
import { randomBytes } from "node:crypto";
import type { ClockPort, Grant, IdPort } from "@hades/schemas";
import type { SecretStore, Vault, VaultOpenOptions } from "@hades/vault";
import { createVaultdCore, type VaultdCore, type VaultdCoreOptions } from "./core";
import type { SecretResolver } from "./egress/broker";
import { createConsoleApi, createRuntimeApi } from "./api/local";
import { requireRootedCeiling, type TokenCeilingOptions } from "./ceiling";
import type { Endpoint } from "./api/protocol";
import { VaultdServer, type ListenSpec, type ServerLimits } from "./api/server";
import { keystorePassphraseVerifier } from "./passphrase";
import { StepUpVerifier } from "./stepup";
import { SqliteStore } from "./sqlite-store";

export const systemClock: ClockPort = { now: () => new Date() };

/** Random, unguessable ids: `card_`, `rcpt_`, `tok_` followed by 120 bits. */
export const randomIds: IdPort = {
  next: (prefix) => `${prefix}_${randomBytes(15).toString("base64url")}`,
};

/** Hands the egress broker a secret only for a host the secret is bound to, audited by the vault. */
export function vaultSecretResolver(secrets: SecretStore): SecretResolver {
  return {
    resolve: (handle, host) =>
      secrets.resolveForHost(handle, host, { actor: "vaultd:egress", purpose: "egress" }),
    bindings: async (handle) => {
      const meta = await secrets.getMetadata(handle, { actor: "vaultd:egress" });
      return meta?.hosts ?? undefined;
    },
  };
}

export interface StartVaultdOptions {
  /** An unlocked vault. The caller keeps ownership: stop vaultd first, then close the vault. */
  vault: Vault;
  runtime: ListenSpec;
  /** Without it there is no console listener, so nothing can be approved over a socket. */
  console?: ListenSpec;
  /**
   * The user's own grant: one more layer in every token request, outside the runtime's reach. It
   * must set filesystem `roots` on every grant, or vaultd does not start (F12).
   */
  ceiling?: Grant[];
  /** TEST ONLY: start without a rooted `ceiling`. Never set it in a deployment (F12). */
  unsafeAllowUnrootedCeiling?: boolean;
  /**
   * Tools and reserved classes any token may hold (default: the catalog's tools, no reserved
   * class). A deployment that wants approval cards for money, publishing, deploys or irreversible
   * actions must list those classes here: it is the operator's explicit decision (F1).
   */
  tokenCeiling?: TokenCeilingOptions;
  limits?: ServerLimits;
  clock?: ClockPort;
  ids?: IdPort;
  /** Seams for tests and for the CLI: egress transport and DNS, lifetimes, tool catalog. */
  core?: Pick<
    VaultdCoreOptions,
    "egress" | "catalog" | "stepUp" | "receiptTtlMs" | "maxTtlSeconds" | "approvals"
  >;
  /** TEST ONLY: lets the passphrase check accept the vault's test-strength KDF settings. */
  unsafeTestKdf?: VaultOpenOptions["unsafeTestKdf"];
}

export interface RunningVaultd {
  core: VaultdCore;
  server: VaultdServer;
  store: SqliteStore;
  endpoints: { runtime: Endpoint; console?: Endpoint };
  /** Stops the listeners. Does not close the vault. */
  stop(): Promise<void>;
}

export async function startVaultd(o: StartVaultdOptions): Promise<RunningVaultd> {
  // Before anything is built, so a refusal leaves nothing half-started (F12).
  if (o.unsafeAllowUnrootedCeiling !== true) requireRootedCeiling(o.ceiling);
  const { vault } = o;
  const clock = o.clock ?? systemClock;
  const store = new SqliteStore(vault.db, clock);
  const verifyPassphrase = keystorePassphraseVerifier(vault.dir, {
    ...(o.unsafeTestKdf ? { unsafeTestKdf: o.unsafeTestKdf } : {}),
  });
  const core = createVaultdCore({
    store,
    audit: vault.audit,
    clock,
    ids: o.ids ?? randomIds,
    secrets: vaultSecretResolver(vault.secrets),
    redact: vault.scrubber.scrub,
    // The store is the vault's own, so lockouts and failure counts survive a restart: crashing
    // vaultd must not be a way to reset a lockout (F5).
    presence: new StepUpVerifier({ clock, verifyPassphrase, store, ...(o.core?.stepUp ?? {}) }),
    ...(o.core?.catalog ? { catalog: o.core.catalog } : {}),
    ...(o.core?.receiptTtlMs !== undefined ? { receiptTtlMs: o.core.receiptTtlMs } : {}),
    ...(o.core?.maxTtlSeconds !== undefined ? { maxTtlSeconds: o.core.maxTtlSeconds } : {}),
    ...(o.core?.egress ? { egress: o.core.egress } : {}),
    // Approval happens only in the console, with a presence check, whatever the card says.
    approvals: { requireStepUpForAll: true, ...(o.core?.approvals ?? {}) },
  });
  const server = new VaultdServer({
    runtime: createRuntimeApi({
      core,
      audit: vault.audit,
      ...(o.ceiling ? { ceiling: o.ceiling } : {}),
      ...(o.unsafeAllowUnrootedCeiling ? { unsafeAllowUnrootedCeiling: true } : {}),
      ...(o.tokenCeiling ? { tokenCeiling: o.tokenCeiling } : {}),
    }),
    ...(o.console ? { console: createConsoleApi(core) } : {}),
    ...(o.limits ? { limits: o.limits } : {}),
    redact: vault.scrubber.scrub,
  });
  const endpoints = await server.listen({
    runtime: o.runtime,
    ...(o.console ? { console: o.console } : {}),
  });
  return { core, server, store, endpoints, stop: () => server.close() };
}
