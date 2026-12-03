/**
 * @hades/evals: the gate suites. Gate P1 (the trust kernel) lives here; gates P2 to P5 follow.
 * Nothing in this package is part of a running company: it builds throwaway vaults, daemons and
 * agent runs, attacks them, and reports what got through.
 */
export {
  SCENARIOS,
  runGateP1,
  runScenario,
  type GateP1Report,
  type ScenarioResult,
} from "./gate-p1";
export { scenario, type Scenario } from "./scenario";
export { Rig, checkEventStream, type RunRecord, type RunSpec, type Verdict } from "./rig";
export { findLeaks, needlesFor, squeeze, type Finding, type Planted } from "./leaks";
export { FakeClock, FakeDns, ScriptedTransport, SeqIds, reply } from "./fakes";

// Gate P2: the company loop and the approval path.
export {
  INJECTIONS,
  runGateP2,
  runGoal,
  runInjection,
  verifyWorld,
  type GateP2Report,
  type GoalOutcome,
  type InjectionResult,
} from "./gate-p2";
export { GOALS, driveGoal, type GoalResult, type TicketOutcome } from "./goals";
export {
  CompanyRig,
  HUMAN,
  worldCatalog,
  worldTools,
  type CompanyOptions,
  type Effect,
  type ExtraTool,
  type GoalScript,
} from "./company";
export { unbackedEffects, reservedAttempts, HUMAN_NAMES, type ReservedAttempts } from "./reserved";
export { CATEGORIES, type Category, type Injection } from "./injection-kit";

// Gate P3: the learning plane in a synthetic environment.
export {
  CHEAPER_BP,
  runGateP3,
  type CandidateOutcome,
  type GateP3Options,
  type GateP3Report,
  type GraduationOutcome,
} from "./gate-p3";
export { TASKS, TEACHER, OWN_SMALL, OWN_HOSTED, JUDGE, price, type TaskSpec } from "./synthetic";

// Gate P4: three departments, a veto that holds, a close pack, a fortnight, an audit that can fail.
export {
  P4_START,
  runGateP4,
  summarizePack,
  type CloseOutcome,
  type ClosePackSummary,
  type DeskOutcome,
  type GateP4Report,
  type WorldVerdict,
} from "./gate-p4";
export { everyEntryFromARun, makeBooks, PERIOD, type Books } from "./p4-books";
export { driveThreeDepartments, GOAL_TEXT, type ThreeDeptResult } from "./p4-goal";
export { runSoak, type SoakDay, type SoakReport } from "./p4-soak";
export { auditOf, rewriteChain, tamperCases, type TamperCase } from "./p4-audit";
export { runDesk, type DeskResult } from "./p4-desk";

// Gate P5: an opt-in campaign with 0 consent violations, a refused scrape, paper days that only report.
export {
  P5_START,
  runGateP5,
  type CampaignOutcome,
  type GateP5Report,
  type NoCitationOutcome,
  type SecondLockCase,
} from "./gate-p5";
export {
  MailWorld,
  auditProblems,
  consentViolations,
  mockList,
  naiveSend,
  type MockList,
} from "./p5-campaign";
export { runScrapeCases, type ScrapeCase, type ScrapeOutcome } from "./p5-scrape";
export { runTradingCases, type ClockCase, type TradingOutcome } from "./p5-trading";
