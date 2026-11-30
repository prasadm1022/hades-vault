import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** A SKILL.md the loader accepts for software-development; each test breaks one thing. */
export function skillMd(
  over: {
    name?: string;
    license?: string | null;
    tools?: string[];
    hosts?: string[];
    classes?: string[];
    taskTypes?: string[];
    body?: string;
  } = {},
): string {
  const lines = [
    "---",
    `name: ${over.name ?? "demo-skill"}`,
    "description: Does a small demonstration job. Use when a test needs a skill.",
    ...(over.license === null ? [] : [`license: ${over.license ?? "MIT"}`]),
    "version: 0.1.0",
    "requires:",
    `  tools: [${(over.tools ?? ["fs.read"]).join(", ")}]`,
    `  hosts: [${(over.hosts ?? []).join(", ")}]`,
    `  classes: [${(over.classes ?? ["read"]).join(", ")}]`,
    `task-types: [${(over.taskTypes ?? ["software-development.demo"]).join(", ")}]`,
    "---",
    "",
    over.body ?? "# Demo\n\nRead the file you were asked about and report what it says.\n",
  ];
  return lines.join("\n");
}

export const role = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: "demo-role",
    title: "Demo",
    department: "software-development",
    team: "delivery",
    description: "A demonstration role.",
    defaultSkills: ["demo-skill"],
    defaultGrants: [{ tool: "fs.read", classes: ["read"] }],
    ...over,
  });

export const sop = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: "demo-sop",
    title: "Demo",
    version: "0.1.0",
    department: "software-development",
    taskTypes: ["software-development.demo"],
    stages: {},
    ...over,
  });

export const manifest = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: "demo",
    department: "software-development",
    version: "0.1.0",
    license: "MIT",
    description: "A demonstration pack.",
    roles: ["demo-role"],
    sops: ["demo-sop"],
    skills: ["demo-skill"],
    ...over,
  });

export type Files = Record<string, string | null>;

export const baseFiles = (): Files => ({
  "pack.json": manifest(),
  "README.md": "# demo\n",
  "roles/demo-role.json": role(),
  "sops/demo-sop.json": sop(),
  "skills/demo-skill/SKILL.md": skillMd(),
});

/** Write a pack under `root/<id>`; a `null` entry removes a base file. Returns the pack directory. */
export async function writePack(root: string, files: Files, id = "demo"): Promise<string> {
  const dir = join(root, id);
  for (const [rel, text] of Object.entries({ ...baseFiles(), ...files })) {
    if (text === null) continue;
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
  return dir;
}

export async function tempDir(): Promise<{ dir: string; done: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "hv-packs-"));
  return { dir, done: () => rm(dir, { recursive: true, force: true }) };
}
