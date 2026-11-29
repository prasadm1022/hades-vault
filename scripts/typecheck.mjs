// Typecheck each package on its own so agents are not blocked by errors in unrelated packages.
// Usage: npm run typecheck            (all packages)
//        npm run typecheck -- vault   (just packages/vault)
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkgsDir = resolve(root, "packages");
const wanted = process.argv
  .slice(2)
  .map((a) => a.replace(/^@hades\//, "").replace(/^packages\//, ""));
const all = readdirSync(pkgsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(resolve(pkgsDir, d.name, "tsconfig.json")))
  .map((d) => d.name);
const targets = wanted.length ? wanted : all;
for (const t of targets) {
  if (!all.includes(t)) {
    console.error(`unknown package: ${t}`);
    process.exit(2);
  }
}

const tsc = resolve(root, "node_modules/typescript/bin/tsc");
const run = (name) =>
  new Promise((done) => {
    const child = spawn(
      process.execPath,
      [tsc, "--noEmit", "-p", resolve(pkgsDir, name, "tsconfig.json")],
      {
        cwd: root,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let out = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (out += b));
    child.on("close", (code) => done({ name, code, out }));
  });

const queue = [...targets];
const results = [];
const worker = async () => {
  while (queue.length) {
    const name = queue.shift();
    const r = await run(name);
    results.push(r);
    console.log(`${r.code === 0 ? "ok  " : "FAIL"} @hades/${name}`);
    if (r.code !== 0) console.log(r.out.trim());
  }
};
await Promise.all(Array.from({ length: 3 }, worker));
process.exit(results.some((r) => r.code !== 0) ? 1 : 0);
