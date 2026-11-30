import { DepartmentId, Id, SemVer, SkillName } from "@hades/schemas";
import { z } from "zod";

/**
 * SPDX ids a pack or a pack skill may declare. This is the PERMISSIVE set in
 * scripts/check-license.mjs and knowledge/policies/license-and-reuse.md: change all three together.
 */
export const PERMISSIVE_LICENSES: readonly string[] = [
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "0BSD",
  "CC0-1.0",
  "Unlicense",
  "MIT OR Apache-2.0",
  "Apache-2.0 OR MIT",
];

/**
 * `pack.json`. The lists are the complete content of the pack: the loader refuses a file in
 * `roles/`, `sops/` or `skills/` that the manifest does not name, so nothing rides along unreviewed.
 */
export const PackManifest = z
  .strictObject({
    id: Id,
    department: DepartmentId,
    version: SemVer,
    license: z.enum(PERMISSIVE_LICENSES as [string, ...string[]]),
    description: z.string().trim().min(1).max(500),
    roles: z.array(Id).max(30).default([]),
    /** Roles HR may hire into any department (project manager, reviewer, tester). */
    genericRoles: z.array(Id).max(10).default([]),
    sops: z.array(Id).max(30).default([]),
    skills: z.array(SkillName).max(60).default([]),
  })
  .superRefine((m, ctx) => {
    for (const [key, list] of [
      ["roles", m.roles],
      ["sops", m.sops],
      ["skills", m.skills],
    ] as const) {
      if (new Set(list).size !== list.length) {
        ctx.addIssue({ code: "custom", path: [key], message: `${key} lists an entry twice` });
      }
    }
    m.genericRoles.forEach((r, i) => {
      if (!m.roles.includes(r)) {
        ctx.addIssue({
          code: "custom",
          path: ["genericRoles", i],
          message: `generic role ${r} is not one of the pack's roles`,
        });
      }
    });
  });
export type PackManifest = z.infer<typeof PackManifest>;
