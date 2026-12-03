export { MemoryStore, Mutex, type Store } from "./store";
export { SqliteStore, VAULTD_MIGRATIONS } from "./sqlite-store";
export * from "./errors";
export {
  narrow,
  intersectGrants,
  intersectConstraints,
  intersectToolPatterns,
  intersectRoots,
  intersectHosts,
  normaliseGrant,
  normaliseRoot,
  normaliseHost,
  parseToolPattern,
  toolMatches,
  hostMatches,
  hostAllowed,
  pathAllowed,
  rootCovers,
  resolveGrant,
  grantAllows,
  isValidToolName,
  MAX_GRANTS,
  type EffectiveGrant,
  type GrantTarget,
} from "./grants";
export {
  ToolCatalog,
  defaultCatalog,
  classifyGit,
  classifyFetch,
  pushTarget,
  gitTarget,
  pathArgTarget,
  fetchTarget,
  renderFact,
  maxClass,
  type ToolDescriptor,
  type CallDescription,
  type CallTarget,
} from "./catalog";
export {
  TokenService,
  generateSigningKey,
  TokenRequestSchema,
  MAX_TOKEN_BYTES,
  type SigningKey,
  type TokenVerifier,
  type TokenServiceOptions,
} from "./tokens";
export { KillSwitch, type KillState } from "./killswitch";
export {
  StepUpVerifier,
  StepUpProof,
  hotp,
  totp,
  verifyTotp,
  totpCounter,
  constantTimeEqual,
  type PresenceVerifier,
  type StepUpResult,
  type StepUpOptions,
  type TotpOptions,
  type TotpAlgorithm,
} from "./stepup";
export { parseRemoteUrl, type RemoteTarget } from "./remote-url";
export { ReceiptBook, type ReceiptBookOptions } from "./receipts";
export {
  ApprovalService,
  approvalPortFacade,
  approvalDeciderFacade,
  DEFAULT_CARD_TTL_MS,
  WEEKLY_CARD_TARGET,
  type ApprovalDecider,
  type ApprovalServiceOptions,
  type CardBinding,
  type DecideInput,
  type Digest,
} from "./approvals";
export { TaintTracker, scopeOf, type TaintReader, type TaintScope } from "./taint";
export { RunCounters, type CounterLimit, type TakeResult } from "./counters";
export { Gateway, type Executor, type ExecutorContext, type GatewayOptions } from "./gateway";
export { receiptCoverage, type CoverageReport, type CoverageProblem } from "./coverage";
export {
  QuarantinedReader,
  findFreeText,
  type QuarantineOptions,
  type QuarantinedResult,
} from "./quarantine";
export { EgressBroker, callLimits, type EgressOptions, type SecretResolver } from "./egress/broker";
export { classifyAddress, parseIPv6, type AddressVerdict } from "./egress/ip";
export {
  NodeHttpTransport,
  SystemDnsResolver,
  type DnsResolver,
  type HttpTransport,
  type ResolvedAddress,
  type TransportRequest,
  type TransportResponse,
} from "./egress/transport";
export {
  ceilingGrants,
  checkCeilingOptions,
  requireRootedCeiling,
  rootedCeilingProblem,
  workspaceCeiling,
  type TokenCeilingOptions,
} from "./ceiling";
export { createVaultdCore, type VaultdCore, type VaultdCoreOptions } from "./core";
export { keystorePassphraseVerifier } from "./passphrase";
export {
  startVaultd,
  vaultSecretResolver,
  systemClock,
  randomIds,
  type RunningVaultd,
  type StartVaultdOptions,
} from "./daemon";
export { runVaultd, VaultdStartError, type RunVaultdOptions } from "./run";
export {
  API_VERSION,
  ApiError,
  CONSOLE_ROUTES,
  RUNTIME_ROUTES,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_WAIT_MS,
  errorFromWire,
  ISSUER_HEADER,
  ISSUER_ROUTES,
  isIssuerRoute,
  routePath,
  runOnlyEndpoint,
  statusForCode,
  type Audience,
  type ConsoleRoute,
  type Endpoint,
  type RuntimeRoute,
  type WireError,
} from "./api/protocol";
export type { ConsoleApi, VaultPorts } from "./api/types";
export {
  AuditAppendInput,
  createConsoleApi,
  createRuntimeApi,
  type RuntimeApiDeps,
} from "./api/local";
export {
  VaultdServer,
  type ListenSpec,
  type ServerLimits,
  type ServerOptions,
  type ServerStats,
} from "./api/server";
export { ConsoleClient, VaultClient, type ClientOptions } from "./api/client";
