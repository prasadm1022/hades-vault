/**
 * @hades/cli: the `hades` command. `runCli(argv, ctx)` is the whole program; `main.ts` calls it
 * with the real terminal and `dist/hades.mjs` is that file bundled. The demo is exported so the
 * learning plane can extend it (`runDemo({ extend })`).
 */
export { runCli, topHelp, toCliError, VERSION } from "./cli";
export {
  defaultContext,
  type CliContext,
  type ProviderChoice,
  type ProviderFactory,
} from "./context";
export { CliError, ExitCode, exitName, type ExitName } from "./exit";
export type { CliIo } from "./io";
export { COMMANDS } from "./commands";
export { HadesConfig, pathsFor, resolveHome, type Paths } from "./config";
export {
  DEMO_GOAL,
  DEMO_PASSPHRASE,
  demoBrain,
  demoCatalog,
  demoPricing,
  demoProvider,
  demoRoles,
  demoTools,
  runDemo,
  type DemoOptions,
  type DemoResult,
  type DemoWorld,
} from "./demo";
export { reconcile, openCompany, parseDollars, type Applied, type Company } from "./company";
