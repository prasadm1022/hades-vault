// A fake coding-agent CLI for the teacher tests. The tests copy this file to a temp directory
// under the names `claude`, `codex` and `qodercli`, and it answers in the format that CLI's profile
// expects. FAKE_MODE picks the behaviour. Nothing here touches the network.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import process from "node:process";
import { setInterval, setTimeout } from "node:timers";

const who = basename(process.argv[1]);
const mode = process.env.FAKE_MODE ?? "ok";
const args = process.argv.slice(2);

if (args[0] === "--version") {
  process.stdout.write(`${who} 9.9.9 (fake)\n`);
  process.exit(0);
}

// A safety net so a test that fails never leaves this running for long.
setTimeout(() => process.exit(3), 60_000).unref();

const forever = () => setInterval(() => undefined, 1000);
const dumpPids = (extra = {}) => {
  if (process.env.FAKE_PIDS)
    writeFileSync(process.env.FAKE_PIDS, JSON.stringify({ pid: process.pid, ...extra }));
};
/** A helper process that shares our stdio, like a language server a real CLI starts. */
const helper = () =>
  spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000); setTimeout(() => process.exit(3), 60000)"],
    {
      stdio: "inherit",
    },
  );

let stdin = "";
if (mode !== "no-read") {
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) stdin += chunk;
}
const promptText = who === "qodercli" ? (args[args.indexOf("-p") + 1] ?? "") : stdin;

if (process.env.FAKE_DUMP)
  writeFileSync(
    process.env.FAKE_DUMP,
    JSON.stringify({ who, args, stdin, env: process.env, cwd: process.cwd() }),
  );

const answer = `pong: ${promptText.slice(0, 60)}`;
const cost = mode === "costly" ? 5 : 0.0123;

switch (mode) {
  case "ok":
  case "costly":
  case "no-read":
    if (who === "claude")
      process.stdout.write(
        JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: answer,
          num_turns: 2,
          total_cost_usd: cost,
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_input_tokens: 3,
            cache_creation_input_tokens: 2,
          },
          modelUsage: { "fake-model-1": {} },
        }),
      );
    else if (who === "codex")
      process.stdout.write(
        [
          { type: "thread.started", thread_id: "t1" },
          { type: "turn.started" },
          { type: "item.completed", item: { id: "i0", type: "reasoning", text: "thinking" } },
          { type: "item.completed", item: { id: "i1", type: "agent_message", text: answer } },
          {
            type: "turn.completed",
            usage: { input_tokens: 20, cached_input_tokens: 4, output_tokens: 7 },
          },
        ]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n",
      );
    else process.stdout.write(`${answer}\n`);
    break;
  case "fail":
    process.stderr.write(`boom: ${process.env.FAKE_SECRET ?? "no secret"}\n`);
    process.exit(2);
    break;
  case "budget":
    process.stdout.write(
      JSON.stringify({
        type: "result",
        subtype: "error_max_budget_usd",
        is_error: true,
        result: "Exceeded the budget",
        total_cost_usd: 0.5,
        num_turns: 1,
      }),
    );
    process.exit(1);
    break;
  case "error-json":
    process.stdout.write(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: true,
        result: "Not logged in",
        num_turns: 1,
      }),
    );
    process.exit(1);
    break;
  case "garbage":
    process.stdout.write("this is not json at all");
    break;
  case "big": {
    const chunk = "x".repeat(65_536);
    for (let i = 0; i < 160; i++) process.stdout.write(chunk);
    break;
  }
  case "hang": {
    const h = helper();
    dumpPids({ helper: h.pid });
    forever();
    break;
  }
  case "ignore-term": {
    process.on("SIGTERM", () => undefined);
    const h = helper();
    dumpPids({ helper: h.pid });
    forever();
    break;
  }
  case "straggler": {
    // Exit at once, leaving a helper that still holds our stdout open.
    const h = helper();
    dumpPids({ helper: h.pid });
    process.stdout.write(
      JSON.stringify({ type: "result", subtype: "success", result: "left a helper behind" }),
    );
    process.exit(0);
    break;
  }
  default:
    process.stderr.write(`unknown FAKE_MODE ${mode}\n`);
    process.exit(64);
}
