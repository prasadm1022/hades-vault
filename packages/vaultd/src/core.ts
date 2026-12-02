/**
 * Wiring helper: builds every vaultd service from its injected dependencies so the server
 * (HV-026), the CLI and the tests all assemble the same graph.
 */
import type { AuditPort, ClockPort, IdPort } from "@hades/schemas";
import { ApprovalService, type ApprovalServiceOptions } from "./approvals";
import { defaultCatalog, type ToolCatalog } from "./catalog";
import { RunCounters } from "./counters";
import { EgressBroker, type EgressOptions, type SecretResolver } from "./egress/broker";
import { Gateway } from "./gateway";
import { KillSwitch } from "./killswitch";
import { ReceiptBook } from "./receipts";
import { StepUpVerifier, type PresenceVerifier, type StepUpOptions } from "./stepup";
import type { Store } from "./store";
import { TaintTracker } from "./taint";
import { generateSigningKey, TokenService, type SigningKey } from "./tokens";

export interface VaultdCoreOptions {
  store: Store;
  audit: AuditPort;
  clock: ClockPort;
  ids: IdPort;
  secrets: SecretResolver;
  catalog?: ToolCatalog;
  signingKey?: SigningKey;
  /** Presence check for approvals, taint clearing and kill-switch reset. */
  presence?: PresenceVerifier;
  stepUp?: Omit<StepUpOptions, "clock">;
  /** HMAC key for receipts (32+ bytes); random per process if omitted. */
  receiptKey?: Uint8Array;
  receiptTtlMs?: number;
  approvals?: Partial<
    Pick<
      ApprovalServiceOptions,
      "defaultTtlMs" | "maxTtlMs" | "secondApproverFor" | "schedule" | "requireStepUpForAll"
    >
  >;
  egress?: Partial<
    Pick<
      EgressOptions,
      | "transport"
      | "dns"
      | "maxRedirects"
      | "maxResponseBytes"
      | "maxRequestBytes"
      | "allowedPorts"
      | "redact"
    >
  >;
  redact?: (s: string) => string;
  maxTtlSeconds?: number;
}

export function createVaultdCore(o: VaultdCoreOptions) {
  const catalog = o.catalog ?? defaultCatalog();
  // Lockouts and failure counts persist with the rest of vaultd's state.
  const presence =
    o.presence ?? new StepUpVerifier({ clock: o.clock, store: o.store, ...(o.stepUp ?? {}) });
  const killSwitch = new KillSwitch({ store: o.store, audit: o.audit, clock: o.clock, presence });
  const taint = new TaintTracker({ store: o.store, audit: o.audit, clock: o.clock, presence });
  const tokens = new TokenService({
    signingKey: o.signingKey ?? generateSigningKey("k1"),
    clock: o.clock,
    ids: o.ids,
    store: o.store,
    audit: o.audit,
    killSwitch,
    // A ticket or employee with tainted history gets tainted tokens (F2).
    scopeTaint: (w) => taint.scopeTaint(w),
    ...(o.maxTtlSeconds !== undefined ? { maxTtlSeconds: o.maxTtlSeconds } : {}),
  });
  const receipts = new ReceiptBook({
    store: o.store,
    clock: o.clock,
    ids: o.ids,
    audit: o.audit,
    ...(o.receiptKey ? { key: o.receiptKey } : {}),
    ...(o.receiptTtlMs !== undefined ? { ttlMs: o.receiptTtlMs } : {}),
  });
  const approvals = new ApprovalService({
    store: o.store,
    clock: o.clock,
    ids: o.ids,
    audit: o.audit,
    catalog,
    receipts,
    presence,
    taint,
    ...(o.redact ? { redact: o.redact } : {}),
    ...(o.approvals ?? {}),
  });
  const counters = new RunCounters(o.store);
  const egress = new EgressBroker({
    tokens,
    audit: o.audit,
    secrets: o.secrets,
    taint,
    counters,
    catalog,
    ...(o.redact ? { redact: o.redact } : {}),
    ...(o.egress ?? {}),
  });
  const gateway = new Gateway({
    tokens,
    catalog,
    approvals,
    receipts,
    taint,
    counters,
    audit: o.audit,
    clock: o.clock,
    egress,
    ...(o.redact ? { redact: o.redact } : {}),
  });
  return {
    catalog,
    presence,
    killSwitch,
    tokens,
    taint,
    receipts,
    approvals,
    counters,
    egress,
    gateway,
  };
}

export type VaultdCore = ReturnType<typeof createVaultdCore>;
