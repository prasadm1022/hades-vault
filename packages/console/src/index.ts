/**
 * @hades/console: the local approval console. A request handler (`createConsoleHandler`) that any
 * process holding a `ConsoleBackend` can mount, and `listenConsole` to put it on loopback.
 * See README.md for what is real, what is simulated and where it runs today.
 */
export { createConsoleHandler, CONSOLE_CSP, type ConsoleHandle } from "./handler";
export { listenConsole, type ListeningConsole } from "./serve";
export type {
  BudgetView,
  ConsoleBackend,
  ConsoleDeps,
  ConsoleDigest,
  ConsoleLimits,
} from "./types";
