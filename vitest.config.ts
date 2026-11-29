import { existsSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = dirname(fileURLToPath(import.meta.url));
const pkgsDir = resolve(root, "packages");

// Every packages/<name> with a src/index.ts is importable as @hades/<name> (public API only).
const alias = readdirSync(pkgsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(resolve(pkgsDir, d.name, "src/index.ts")))
  .map((d) => ({
    find: new RegExp(`^@hades/${d.name}$`),
    replacement: resolve(pkgsDir, d.name, "src/index.ts"),
  }));

export default defineConfig({
  resolve: { alias },
  test: {
    include: ["packages/*/test/**/*.test.ts", "scripts/**/*.test.{ts,mjs}"],
    environment: "node",
    pool: "forks",
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
