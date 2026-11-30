/**
 * Terminal access behind one interface, so tests can script a person and the CLI never touches
 * `process` directly in command code. Secrets are read without echo and only from a terminal;
 * the one exception is the first line of stdin for commands that explicitly ask for it
 * (`--passphrase-stdin`), which is how a script hands over a passphrase without argv or env.
 */
import { createInterface } from "node:readline";
import { CliError, ExitCode } from "./exit";

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
  /** A person is at a terminal (stdin and stderr are TTYs). Approvals, resets and budgets need it. */
  readonly interactive: boolean;
  /** No echo. Throws `denied` when there is no terminal. */
  readSecret(prompt: string): Promise<string>;
  /** The first line of stdin, or undefined when stdin is empty. */
  readStdinLine(): Promise<string | undefined>;
}

/** Control characters that could rewrite a terminal (escape sequences, bidi overrides) become spaces. */
/* eslint-disable no-control-regex -- stripping control characters is the point */
const UNSAFE_TEXT = new RegExp(
  "[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069]",
  "g",
);
/* eslint-enable no-control-regex */
export const clean = (s: unknown): string => String(s).replace(UNSAFE_TEXT, " ");

export function realIo(): CliIo {
  const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
  return {
    out: (t) => void process.stdout.write(t),
    err: (t) => void process.stderr.write(t),
    interactive,
    async readSecret(prompt) {
      if (!interactive) {
        throw new CliError(
          ExitCode.denied,
          "this needs a person at a terminal",
          "Run it yourself in a terminal; secrets are never read from a pipe here.",
        );
      }
      const stdin = process.stdin;
      process.stderr.write(prompt);
      const wasRaw = stdin.isRaw;
      stdin.setRawMode(true);
      stdin.resume();
      stdin.setEncoding("utf8");
      return new Promise<string>((resolve, reject) => {
        const typed: string[] = [];
        // 0 normal, 1 after ESC, 2 inside a CSI sequence (arrow keys and the like)
        let esc = 0;
        const finish = (done: () => void): void => {
          stdin.off("data", onData);
          stdin.setRawMode(wasRaw);
          stdin.pause();
          process.stderr.write("\n");
          done();
        };
        const onData = (chunk: string): void => {
          for (const ch of chunk) {
            if (esc === 1) {
              esc = ch === "[" ? 2 : 0;
              continue;
            }
            if (esc === 2) {
              if (ch >= "@" && ch <= "~") esc = 0;
              continue;
            }
            if (ch === "\u001b") esc = 1;
            else if (ch === "\r" || ch === "\n") return finish(() => resolve(typed.join("")));
            else if (ch === "\u0003" || (ch === "\u0004" && typed.length === 0)) {
              return finish(() => reject(new CliError(ExitCode.interrupted, "interrupted")));
            } else if (ch === "\u007f" || ch === "\b") typed.pop();
            else if (ch >= " ") typed.push(ch);
          }
        };
        stdin.on("data", onData);
      });
    },
    async readStdinLine() {
      const rl = createInterface({ input: process.stdin });
      const line = await new Promise<string | undefined>((resolve) => {
        rl.once("line", resolve);
        rl.once("close", () => resolve(undefined));
      });
      rl.close();
      return line?.replace(/\r$/, "");
    },
  };
}
