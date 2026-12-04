/**
 * @hades/trace: the company's timeline, as the dashboard already understands it.
 *
 * `TraceBus` is the append-only log every endpoint reads. `Projection` turns live org tables into
 * the boot payload. `createTraceApp`/`listenTrace` serve the four routes, `CompanyWatcher` derives
 * deltas, `Operator` applies the four console actions, and `createRunTraceSink` lets `hades run`
 * write real runs into the same log. `LogCodec`/`TraceRecorder` produce a recording the console can
 * replay with `VITE_HADES_SOURCE=log`.
 */
export { TraceBus, TraceBusError, openTraceBus } from "./bus";
export {
  CONSOLE_DEPARTMENTS,
  consoleDept,
  consoleDeptId,
  deptStatus,
  roomCentre,
  type ConsoleDeptSpec,
} from "./departments";
export {
  EVENT_TYPES,
  isTraceEvent,
  type Away,
  type Affect,
  type Approval,
  type ApprovalCreated,
  type ApprovalKind,
  type ApprovalResolved,
  type AuditEvent,
  type Base,
  type BootPayload,
  type BrainKind,
  type CompanyBoot,
  type DailyPoint,
  type Department,
  type Envelope,
  type EnvelopeSpend,
  type EventSource,
  type FxEvent,
  type Goal,
  type GoalProgress,
  type GoalState,
  type Handoff,
  type HostMetricsEvent,
  type Id,
  type LeaveEvent,
  type MoneyDim,
  type PolicyEvent,
  type PolicyKey,
  type PolicyState,
  type Project,
  type ReservedClass,
  type RitualEvent,
  type Run,
  type RunCompleted,
  type Seat,
  type SeatAffectEvent,
  type SeatStatus,
  type SeatStatusEvent,
  type SenseLoad,
  type SupportGiven,
  type TaskType,
  type Ticket,
  type TicketAssign,
  type TicketCreated,
  type TicketKind,
  type TicketState,
  type TicketStateEvent,
  type Tier,
  type ToolUse,
  type TraceEvent,
  type TraceEventInput,
  type TurnStart,
  type TurnStep,
} from "./events";
export { hostMetrics } from "./host";
export {
  LOG_VERSION,
  LogCodec,
  decodeRecording,
  encodeRecording,
  type LogHeader,
} from "./logcodec";
export { Projection, deptCentre, tablesFromStore, toUsd, type OrgTables } from "./projection";
export { CompanyWatcher, consoleApproval, type ApprovalReader, type WatcherDeps } from "./watch";
export { Operator, type OperatorDeps, type OperatorResult } from "./operator";
export {
  createTraceApp,
  listenTrace,
  type ListeningTrace,
  type TraceApp,
  type TraceAppOptions,
} from "./server";
export { createRunTraceSink, type RunSinkDeps, type SeatRef } from "./runsink";
export { TraceRecorder, type RecorderDeps, type RecordingPaths } from "./recorder";
