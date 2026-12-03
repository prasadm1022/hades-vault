/** `npm run build` makes one file that runs on its own: no install step, no node_modules next to it. */
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const BUNDLE = join(ROOT, "dist/hades.mjs");

describe("the bundled hades.mjs", () => {
  it("is one file built by npm run build, and runs from an empty directory", () => {
    execFileSync(process.execPath, [join(ROOT, "scripts/build.mjs")], { cwd: ROOT, stdio: "pipe" });
    expect(existsSync(BUNDLE)).toBe(true);
    expect(statSync(BUNDLE).size).toBeGreaterThan(100_000);
    const text = readFileSync(BUNDLE, "utf8");
    expect(text.startsWith("#!/usr/bin/env node\n")).toBe(true);
    // everything is inside it: no import of a workspace package or a path in this checkout
    expect(text).not.toMatch(/from ["']@hades\//);
    expect(text).not.toContain(ROOT);

    const cwd = mkdtempSync(join(tmpdir(), "hades-bundle-"));
    try {
      const run = (args: string[]) =>
        spawnSync(process.execPath, [BUNDLE, ...args], {
          cwd,
          env: {
            PATH: process.env.PATH ?? "",
            NODE_NO_WARNINGS: "1",
            HADES_HOME: join(cwd, "home"),
          },
          encoding: "utf8",
        });
      const help = run(["--help"]);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("Commands:");
      expect(help.stdout).toContain("demo");
      const doctor = run(["doctor", "--json"]);
      expect(doctor.status).toBe(3); // not set up here: a documented exit code
      expect(JSON.parse(doctor.stdout.trim()).ok).toBe(false);
      // The packs ship in dist/packs, beside the bundle, and the bundle reads only from there.
      const packs = run(["packs", "list", "--json"]);
      expect(packs.status, packs.stderr).toBe(0);
      const listed = JSON.parse(packs.stdout.trim()).result;
      expect(listed.root).toBe(join(ROOT, "dist/packs"));
      expect(listed.packs.map((x: { id: string }) => x.id)).toEqual(
        expect.arrayContaining(["marketing", "software-development", "treasury-trading"]),
      );
      // A hades.mjs copied away on its own has no packs, and does not look in the folder above it.
      mkdirSync(join(cwd, "stray/packs/not-ours"), { recursive: true });
      mkdirSync(join(cwd, "stray/bin"), { recursive: true });
      copyFileSync(BUNDLE, join(cwd, "stray/bin/hades.mjs"));
      const lone = spawnSync(
        process.execPath,
        [join(cwd, "stray/bin/hades.mjs"), "packs", "list"],
        {
          cwd,
          env: {
            PATH: process.env.PATH ?? "",
            NODE_NO_WARNINGS: "1",
            HADES_HOME: join(cwd, "home"),
          },
          encoding: "utf8",
        },
      );
      expect(lone.stdout + lone.stderr).toContain("there are no department packs to list");
      const demo = run(["demo", "--json"]);
      expect(demo.status, demo.stderr).toBe(0);
      expect(JSON.parse(demo.stdout.trim()).result).toMatchObject({ signedOff: true });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 60_000);
});
