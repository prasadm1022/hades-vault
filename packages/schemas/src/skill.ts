import { z } from "zod";
import { ActionClass, Sha256Hex, SemVer } from "./common.js";

/** Where a skill sits. Quarantined skills get no tools and no network. */
export const SkillLevel = z.enum(["quarantine", "personal", "team", "department", "company"]);
export type SkillLevel = z.infer<typeof SkillLevel>;

export const SkillName = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

/** What a skill asks for. The run's grants are narrowed to this. */
export const SkillRequires = z.object({
  tools: z.array(z.string()).default([]),
  hosts: z.array(z.string()).default([]),
  classes: z.array(ActionClass).default([]),
});
export type SkillRequires = z.infer<typeof SkillRequires>;

/** Front matter of a SKILL.md (Agent Skills format plus hades fields). */
export const SkillManifest = z.object({
  name: SkillName,
  description: z.string().min(1).max(1024),
  version: SemVer,
  /** SPDX id; every skill declares its own license. */
  license: z.string(),
  requires: SkillRequires.default({ tools: [], hosts: [], classes: [] }),
  taskTypes: z.array(z.string()).default([]),
  /** Where it came from, for imported skills. */
  origin: z
    .object({ url: z.string(), commit: z.string().optional(), license: z.string().optional() })
    .optional(),
});
export type SkillManifest = z.infer<typeof SkillManifest>;

export const SkillRef = z.object({
  name: SkillName,
  version: SemVer,
  contentHash: Sha256Hex,
});
export type SkillRef = z.infer<typeof SkillRef>;

export const ScanFinding = z.object({
  rule: z.string(),
  severity: z.enum(["info", "low", "medium", "high", "critical"]),
  file: z.string(),
  line: z.int().positive().optional(),
  message: z.string(),
});
export type ScanFinding = z.infer<typeof ScanFinding>;
