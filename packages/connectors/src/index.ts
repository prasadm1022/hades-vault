/**
 * @hades/connectors: the connector SDK and its conformance kit.
 *
 * A connector is a set of declared operations (reads and writes) over some backend. The SDK gives
 * every connector the same behaviour: input and output validated by zod, an idempotency key
 * demanded for every write, results tainted, auth by secret handle only, retries with backoff,
 * rate limiting, pagination helpers, and no network except the egress port. The kit in `testing`
 * is what a connector's own tests run to prove it.
 */
export {
  ConnectorError,
  isConnectorError,
  type ConnectorErrorCode,
  type ConnectorErrorDetail,
} from "./errors";
export {
  abortableSleep,
  realDeps,
  throwIfAborted,
  type ConnectorDeps,
  type SleepReason,
} from "./deps";
export { RETRYABLE_STATUSES, RetryPolicy, backoffDelay, parseRetryAfter } from "./retry";
export { RateLimiter, type RateLimit } from "./rate-limit";
export { collect, paginate, type Page, type PaginateOptions } from "./pagination";
export {
  ListInput,
  WRITE_CLASSES,
  listOutput,
  manifestProblems,
  type CallContext,
  type Connector,
  type ConnectorManifest,
  type ConnectorResult,
  type OperationDef,
} from "./types";
export { BaseConnector, isValidIdempotencyKey } from "./connector";
export {
  EgressHttp,
  HttpAuth,
  type HttpClientOptions,
  type HttpRequest,
  type HttpResult,
} from "./http";
export {
  connectorCatalogEntries,
  connectorToolSpecs,
  deriveIdempotencyKey,
  toolName,
} from "./tools";

// Reference connector
export { HttpJsonConfig, HttpJsonConnector, Item } from "./reference/http-json";

// Email and calendar (interfaces, connectors, in-memory mock backends)
export type {
  BackendPage,
  CalendarBackend,
  CalendarEvent,
  CalendarInfo,
  MailMessage,
  MailReadBackend,
  MailSendBackend,
  MailSummary,
  NewCalendarEvent,
  OutgoingMail,
} from "./mail/backends";
export {
  CalendarConnector,
  MailReadConnector,
  MailSendConnector,
  SendInput,
  calendarManifest,
  mailReadManifest,
  mailSendManifest,
} from "./mail/connectors";
export { InMemoryCalendar, InMemoryMailbox } from "./mail/memory";

// Testing kit: mock sandbox, fake time, conformance suite
export { FakeTime } from "./testing/time";
export {
  MockSandbox,
  type Fault,
  type RouteReply,
  type RouteRequest,
  type SandboxCall,
  type SandboxOptions,
} from "./testing/sandbox";
export { installItemsApi, type ItemsApi, type StoredItem } from "./testing/items-api";
export {
  ConformanceFailure,
  conformanceCases,
  runConformance,
  type CaseResult,
  type ConformanceCase,
  type ConformanceEnv,
  type ConformanceHarness,
  type ConformanceReport,
  type ConformanceSubject,
  type HttpBackend,
} from "./testing/conformance";
