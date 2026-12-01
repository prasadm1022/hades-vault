/**
 * @hades/packs: department packs. A pack is data (role templates, SOP definitions, skills) plus a
 * validating loader, so adding a department's content never means changing the core.
 *
 * `loadAllPacks()` reads and checks every pack that ships here, `installPacks()` registers them
 * with the org's role and SOP registries and the skills registry. Nothing in a pack can widen
 * hands: the loader refuses any grant above the department ceiling.
 */
export { PackError, type PackErrorCode } from "./errors";
export { PackManifest, PERMISSIVE_LICENSES } from "./schema";
export {
  loadPack,
  loadAllPacks,
  assertPacksConsistent,
  PACKS_ROOT,
  type LoadedPack,
  type LoadOptions,
  type PackSkill,
} from "./loader";
export {
  installPacks,
  type InstallOptions,
  type InstallReport,
  type InstallTargets,
} from "./install";
export {
  grantViolation,
  requiresViolation,
  isToolPattern,
  forbiddenToolWord,
  FORBIDDEN_TOOL_WORDS,
  type Violation,
} from "./ceiling";
export { producibleKinds, sopProblems } from "./evidence";
export {
  Dossier,
  verifyDossier,
  normaliseText,
  sha256Text,
  type DossierCheck,
  type DossierCheckOptions,
  type DossierProblem,
  type DossierProblemCode,
} from "./research/dossier";
export {
  parseScannerOutput,
  summarize,
  atOrAbove,
  clean,
  requirePin,
  ScannerError,
  SCANNER_TOOLS,
  SCANNERS,
  SEVERITIES,
  MAX_FINDINGS,
  MAX_REPORT_BYTES,
  SidecarPin,
  type NormalizedFinding,
  type ScanParse,
  type ScannerErrorCode,
  type ScannerId,
  type ScannerTool,
  type Severity,
  type SidecarPins,
} from "./scanners";
export {
  AUDIT_CHECK_IDS,
  auditExitCode,
  formatAuditReport,
  runAuditChecks,
  type AuditCheckId,
  type AuditReport,
  type AuditSources,
  type ChainResult,
  type CheckResult,
  type EnvelopeRecord,
  type ExternalWrite,
  type ReceiptRecord,
  type TrialBalanceRow,
} from "./audit";
export * from "./compliance";
