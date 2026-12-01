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
