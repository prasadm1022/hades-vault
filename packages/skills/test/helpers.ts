import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SkillManifest } from "@hades/schemas";
import { afterEach } from "vitest";
import { serializeSkillMd, type SkillFile } from "../src";

export type FileSpec = string | Uint8Array;

const enc = new TextEncoder();
export const bytesOf = (s: FileSpec): Uint8Array => (typeof s === "string" ? enc.encode(s) : s);

export function manifestOf(over: Partial<SkillManifest> = {}): SkillManifest {
  return {
    name: "demo-skill",
    description: "Demonstrates the skill format for tests.",
    version: "1.0.0",
    license: "MIT",
    requires: { tools: [], hosts: [], classes: [] },
    taskTypes: [],
    ...over,
  };
}

/** A SKILL.md with the given manifest overrides and body. */
export const skillMd = (over: Partial<SkillManifest> = {}, body = "# Demo\n\nDo the thing.\n") =>
  serializeSkillMd(manifestOf(over), body);

/** In-memory file set from a path to content map. */
export const fileSet = (spec: Record<string, FileSpec>): SkillFile[] =>
  Object.entries(spec).map(([path, c]) => ({ path, bytes: bytesOf(c) }));

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** A fresh temp directory, removed after the test. */
export async function tmpDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "hv-skills-"));
  dirs.push(d);
  return d;
}

/** Write a skill directory under a fresh temp dir and return its path. */
export async function writeSkillDir(spec: Record<string, FileSpec>, name = "src"): Promise<string> {
  const root = await tmpDir();
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  for (const [path, content] of Object.entries(spec)) {
    const dest = join(dir, ...path.split("/"));
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, bytesOf(content));
  }
  return dir;
}

/** Test-only key generation; the package itself never generates keys. */
export function newKeyPair(): { publicKey: KeyObject; privateKey: KeyObject } {
  return generateKeyPairSync("ed25519");
}
