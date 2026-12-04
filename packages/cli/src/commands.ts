import type { CommandSpec } from "./command";
import { connectCommand } from "./cmd/connect";
import { demoCommand } from "./demo";
import { doctorCommand, initCommand } from "./cmd/init";
import { auditCommand, killCommand, skillsCommand } from "./cmd/misc";
import { intakeCommand } from "./cmd/intake";
import { learnCommand } from "./cmd/learn";
import { packsCommand } from "./cmd/packs";
import { scheduleCommand } from "./cmd/schedule";
import { traceCommand } from "./cmd/trace";
import { consoleCommand, vaultCommand } from "./cmd/vault";
import {
  approveCommand,
  budgetCommand,
  denyCommand,
  employeesCommand,
  goalCommand,
  inboxCommand,
  runCommand,
  statusCommand,
  teamsCommand,
} from "./cmd/work";

export const COMMANDS: CommandSpec[] = [
  initCommand,
  doctorCommand,
  vaultCommand,
  consoleCommand,
  goalCommand,
  inboxCommand,
  approveCommand,
  denyCommand,
  statusCommand,
  employeesCommand,
  teamsCommand,
  skillsCommand,
  packsCommand,
  learnCommand,
  auditCommand,
  budgetCommand,
  killCommand,
  runCommand,
  scheduleCommand,
  intakeCommand,
  connectCommand,
  demoCommand,
  traceCommand,
];
