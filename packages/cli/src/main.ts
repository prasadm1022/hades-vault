/** The bundle entry: `dist/hades.mjs` is this file plus everything it imports. */
import { runCli } from "./cli";
import { defaultContext } from "./context";

const code = await runCli(process.argv.slice(2), defaultContext());
process.exitCode = code;
// Everything is closed by now. A handle someone forgot must not keep a finished command alive.
setTimeout(() => process.exit(code), 3000).unref();
