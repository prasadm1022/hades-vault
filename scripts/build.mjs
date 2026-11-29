// Bundle the hades CLI into one file: dist/hades.mjs (Node 22, ESM, no install step needed).
// Usage: npm run build
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = resolve(root, "packages/cli/src/main.ts");
if (!existsSync(entry)) {
  console.error(`missing ${entry}; the CLI package has no main.ts yet`);
  process.exit(1);
}
const version = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).version;
const outfile = resolve(root, "dist/hades.mjs");
mkdirSync(dirname(outfile), { recursive: true });

await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  tsconfig: resolve(root, "tsconfig.json"),
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __hvCreateRequire } from 'node:module';\nconst require = __hvCreateRequire(import.meta.url);",
  },
  define: { __HADES_VERSION__: JSON.stringify(version) },
  legalComments: "linked",
  logLevel: "info",
});

const sum = createHash("sha256").update(readFileSync(outfile)).digest("hex");
writeFileSync(`${outfile}.sha256`, `${sum}  hades.mjs\n`);
console.log(`built ${outfile}\nsha256 ${sum}`);
