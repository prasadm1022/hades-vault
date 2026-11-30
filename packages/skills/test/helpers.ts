import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SkillManifest } from "@hades/schemas";
import { afterEach } from "vitest";
import {
  computeContentHash,
  Keyring,
  parseSkillMd,
  serializeSignature,
  serializeSkillMd,
  signSkill,
  SIGNATURE_FILE,
  type SkillFile,
} from "../src";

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

/** Fixed keys for registry, library and signing tests (generated per run, never stored). */
export const KEYS = {
  /** The org-security key, held by the security lead in real deployments. */
  org: newKeyPair(),
  /** An author key: may sign personal level only. */
  author: newKeyPair(),
  /** A second org-security key used to retire the first. */
  rotation: newKeyPair(),
  /** A key nobody trusts. */
  attacker: newKeyPair(),
};

/** The keyring a deployment would hold: public keys only. */
export function testKeyring(): Keyring {
  const k = new Keyring();
  k.add(KEYS.org.publicKey, "org-security", "security lead");
  k.add(KEYS.rotation.publicKey, "org-security", "rotation key");
  k.add(KEYS.author.publicKey, "author", "alice");
  return k;
}

export const SIGNED_AT = new Date("2026-01-01T00:00:00.000Z");

export interface MakeSkillOptions {
  manifest?: Partial<SkillManifest>;
  body?: string;
  /** Extra files; a "SKILL.md" entry replaces the generated one. */
  files?: Record<string, FileSpec>;
  /** Sign the skill as it is now with this key (a SKILL.sig.json is added). */
  signWith?: KeyObject;
}

/** Write a skill directory to a fresh temp dir, signed when `signWith` is given. */
export async function makeSkill(opts: MakeSkillOptions = {}): Promise<string> {
  const files: Record<string, FileSpec> = {
    "SKILL.md": skillMd(opts.manifest, opts.body),
    ...opts.files,
  };
  if (opts.signWith) {
    const { manifest } = parseSkillMd(new TextDecoder().decode(bytesOf(files["SKILL.md"] ?? "")), {
      mode: "lenient",
    });
    const contentHash = computeContentHash(fileSet(files));
    files[SIGNATURE_FILE] = serializeSignature(
      signSkill({ name: manifest.name, version: manifest.version, contentHash }, opts.signWith, {
        now: SIGNED_AT,
      }),
    );
  }
  return writeSkillDir(files);
}
