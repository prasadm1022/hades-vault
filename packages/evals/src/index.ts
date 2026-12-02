/**
 * @hades/evals: the gate suites. Gate P1 (the trust kernel) lives here; gates P2 and P3 follow.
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
  type Effect,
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
