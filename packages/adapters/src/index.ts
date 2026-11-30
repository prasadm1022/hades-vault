/**
 * @hades/adapters: how coding agents and Hades reach each other.
 *
 * - Intake (HV-060): an MCP server that lets Claude Code, Codex or Qoder propose goals as drafts
 *   and read their status. It cannot confirm, approve or sign off anything.
 * - Teachers (HV-059): run those same CLIs headlessly as an employee's teacher brain, behind
 *   `AgentRunnerPort`.
 */
export {
  CODING_AGENT_TAINT,
  INTAKE_TOOLS,
  MAX_GOAL_TEXT,
  createIntakeServer,
  serveIntakeOverStdio,
  type IntakeApi,
  type IntakeServerOptions,
  type IntakeToolName,
} from "./intake/server";
