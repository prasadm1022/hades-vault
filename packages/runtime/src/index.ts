/**
 * @hades/runtime public API. Other packages import only from here (`@hades/runtime`).
 *
 * - Providers: `AnthropicProvider`, `OpenAICompatibleProvider`, `ScriptedProvider`,
 *   `ReplayProvider`, `RecordingProvider`, and the `Provider` interface they implement.
 * - The loop: `AgentRunner` (implements `AgentRunnerPort`), `ModelRouter` (implements `ModelPort`).
 * - Tools: `ToolRegistry`, `createBuiltinTools`, `McpPool`, the sandbox policy.
 * - Supporting pieces: cost accounting, compaction, the failure guard, scrubbing, events.
 */

// Providers and the model interface
export type { Provider, ProviderCallOptions, RetryOptions, SleepFn } from "./provider";
export { header, parseRetryAfter, realSleep, withRetry } from "./provider";
export {
  AbortError,
  ProviderError,
  isAbortError,
  isProviderError,
  kindForStatus,
  type ProviderErrorKind,
} from "./errors";
export { AnthropicProvider, ANTHROPIC_VERSION } from "./providers/anthropic";
export { OpenAICompatibleProvider } from "./providers/openai";
export type { HttpProviderOptions } from "./providers/http";
export {
  ScriptedProvider,
  ScriptMismatchError,
  type ScriptExpectation,
  type ScriptStep,
  type ScriptTurn,
  type ScriptedProviderOptions,
} from "./providers/scripted";
export {
  RecordingProvider,
  RecordingFile,
  Recording,
  ReplayMissError,
  ReplayProvider,
  requestKey,
} from "./providers/replay";

// Wire conversions (exported for fixtures, fake servers and other adapters)
export {
  messagesFromAnthropic,
  messagesToAnthropic,
  requestToAnthropic,
  responseFromAnthropic,
  responseToAnthropic,
  stopReasonFromAnthropic,
  usageFromAnthropic,
  usageToAnthropic,
  type AnthropicRequestBody,
} from "./convert/anthropic";
export {
  INVALID_ARGS_KEY,
  messagesFromOpenAI,
  messagesToOpenAI,
  requestToOpenAI,
  responseFromOpenAI,
  responseToOpenAI,
  stopReasonFromOpenAI,
  usageFromOpenAI,
  usageToOpenAI,
  type OpenAIRequestBody,
} from "./convert/openai";
export { ToolNameCodec } from "./convert/toolnames";

// The loop and the router
export {
  AgentRunner,
  type AgentRunResult,
  type AgentRunnerOptions,
  type CompactionConfig,
  type RunExtras,
} from "./agent";
export {
  AllRoutesFailedError,
  DEFAULT_FALLBACK,
  ModelRouter,
  NoRouteError,
  RouteHealth,
  TIER_RANK,
  selectRoutes,
  type AttemptInfo,
  type HealthOptions,
  type ModelRoute,
  type ModelRouterOptions,
  type RoutedResult,
  type RouterCallContext,
  type RouterPolicy,
  type SelectInput,
  type Selection,
} from "./router";
export {
  FailureGuard,
  pruneTools,
  type FailureKind,
  type GuardOptions,
  type GuardTrip,
  type PruneOptions,
} from "./guard";

// Cost
export {
  PriceEntry,
  PricingData,
  PricingTable,
  UnknownModelPriceError,
  ZERO_USAGE,
  addUsage,
} from "./cost/pricing";
export {
  SpendLedger,
  checkMonthlyBudget,
  monthBounds,
  monthKey,
  projectMonthEnd,
  type BudgetCheck,
  type SpendRecord,
} from "./cost/ledger";

// Context compaction
export {
  ContextArchive,
  blockText,
  compactMessages,
  defaultSummarizer,
  estimateMessageTokens,
  estimateMessagesTokens,
  estimateTokens,
  expandArchive,
  messageText,
  parseStub,
  type ArchiveHit,
  type ArchiveSegment,
  type CompactOptions,
  type CompactResult,
  type Summarizer,
  type TokenEstimator,
} from "./compaction";

// Untrusted-content envelope and scrubbing
export { RUNTIME_SYSTEM_NOTE, wrapUntrusted } from "./envelope";
export { REDACTED, composeScrubbers, patternScrubber, type Scrubber } from "./scrub";

// Run events
export {
  MemoryEventSink,
  NULL_SINK,
  RUN_EVENT_TYPES,
  fanOut,
  scrubDeep,
  type ApprovalEvent,
  type CompactionEvent,
  type GuardEvent,
  type ModelCallEvent,
  type RunEndEvent,
  type RunEvent,
  type RunEventInput,
  type RunEventSink,
  type RunEventType,
  type RunStartEvent,
  type TaintEvent,
  type ToolCallEvent,
  type ToolResultEvent,
  type UsageEvent,
} from "./events";

// Tools
export {
  ToolInputError,
  ToolRegistry,
  jsonSchema,
  parseArgs,
  type InternalTool,
  type LocalTool,
  type RegisteredTool,
  type ToolContext,
  type ToolExecResult,
  type VaultTool,
} from "./tools/registry";
export {
  createBuiltinRegistry,
  createBuiltinTools,
  type BuiltinToolOptions,
} from "./tools/builtins";
export { createFsTools, globToRegExp, type FsToolOptions } from "./tools/fs";
export {
  GIT_EXTERNAL,
  GIT_LOCAL,
  GIT_READ,
  GIT_SUBCOMMANDS,
  GIT_CHILD_ENV,
  buildGitArgs,
  createGitTool,
  dangerousConfigKeys,
  type GitToolOptions,
} from "./tools/git";
export { GH_ACTIONS, buildGhArgs, createGhTool, type GhToolOptions } from "./tools/gh";
export { createNetFetchTool } from "./tools/net";
export {
  hostsOfCall,
  isWebTool,
  runPreflight,
  type PreflightOutcome,
  type ScrapePreflight,
  type ScrapePreflightContext,
  type ScrapePreflightDecision,
} from "./tools/preflight";
export * from "./tools/draft-pr";
export {
  createMemoryTools,
  type MemoryRecord,
  type MemoryStore as RuntimeMemoryStore,
} from "./tools/memory";
export { SEARCH_ARCHIVE, createArchiveTool } from "./tools/archive";
export {
  EXEC_SANDBOXED,
  EXEC_UNSANDBOXED,
  createExecTool,
  type ExecToolOptions,
} from "./tools/exec";
export {
  hasGitSegment,
  PathDeniedError,
  PathGuard,
  nodePathFs,
  openChecked,
  probeCaseInsensitive,
  type PathFs,
  type ResolvedPath,
} from "./tools/path";
export {
  clipOutput,
  minimalEnv,
  nodeCommandRunner,
  type CommandOptions,
  type CommandResult,
  type CommandRunner,
} from "./tools/command";

// Sandbox policy
export {
  DockerSandbox,
  SandboxPolicy,
  buildDockerArgs,
  type DockerSandboxOptions,
  type ExecRequest,
  type ExecResult,
  type SandboxAdapter,
  type SandboxMode,
} from "./sandbox";

// MCP
export {
  MOST_RESTRICTIVE_CLASS,
  McpConfigError,
  McpPool,
  McpServerConfig,
  renderMcpContent,
  type McpConnectReport,
  type McpServerConfigInput,
  type McpServerSettings,
} from "./mcp/pool";
