import { DepartmentId, Evidence, Id, MAX_FIX_ROUNDS, SemVer, SopStage } from "@hades/schemas";
import { z } from "zod";
import { fail } from "./errors";
import { isValidSchedule } from "./schedule";

/**
 * What a department pack may say about how its teams run the loop. The loop itself is fixed
 * (brief, plan, build, verify, review, deliver, retro), so a definition can only make a stage
 * stricter or better explained: it adds evidence requirements, adds instructions, prefers roles
 * and lowers the fix-round limit. It has no field for permissions, so it cannot widen hands, and
 * nothing in it can remove a built-in gate or raise the limit of 3 fix rounds.
 */
export const SopStageSpec = z.strictObject({
  /** Appended to the built-in instruction for the stage. Data for the model, never for the engine. */
  instructions: z.string().trim().min(1).max(2000).optional(),
  /**
   * Evidence that must come with a pass of this stage, on top of the built-in gate. Each inner
   * list is one requirement met by any one of its kinds; every requirement must be met.
   */
  requires: z.array(z.array(Evidence.shape.kind).min(1).max(7)).max(5).default([]),
  /** Roles to try first for this stage, in order. Falls back to the built-in choice. */
  roles: z.array(Id).max(6).default([]),
});
export type SopStageSpec = z.infer<typeof SopStageSpec>;

const TaskTypePattern = z.string().regex(/^(?:\*|[a-z0-9-]+\.[a-z0-9-]+)$/);

export const SopDefinition = z
  .strictObject({
    id: Id,
    title: z.string().trim().min(1).max(120),
    version: SemVer,
    department: DepartmentId,
    /** Task types (`<department>.<task>`) this SOP covers; "*" makes it the department default. */
    taskTypes: z.array(TaskTypePattern).min(1).max(30),
    stages: z.partialRecord(SopStage, SopStageSpec).default({}),
    /**
     * When this SOP's work should be opened without a request: `every 6h`, `daily 09:00 UTC`. Read
     * by `hades schedule`, which opens one ticket per slot under a charter a person bound to it.
     * It starts nothing by itself and widens nothing: the ticket still runs the same gated loop.
     */
    schedule: z
      .string()
      .trim()
      .refine(isValidSchedule, 'use "every <n>m|h|d" or "daily HH:MM UTC"')
      .optional(),
    /** Can only lower the limit: more than 3 fix rounds is not something a pack can grant. */
    maxFixRounds: z.int().min(0).max(MAX_FIX_ROUNDS).default(MAX_FIX_ROUNDS),
  })
  .superRefine((def, ctx) => {
    def.taskTypes.forEach((t, i) => {
      if (t !== "*" && !t.startsWith(`${def.department}.`)) {
        ctx.addIssue({
          code: "custom",
          path: ["taskTypes", i],
          message: `task type ${t} is not in department ${def.department}`,
        });
      }
    });
  });
export type SopDefinition = z.infer<typeof SopDefinition>;

/**
 * SOP definitions by id, with the one that applies to a ticket found by department and task type.
 * An exact task type beats the department default. Two definitions that claim the same task type
 * are refused when registered, so which one runs never depends on registration order.
 */
export class SopRegistry {
  private readonly defs = new Map<string, SopDefinition>();

  constructor(definitions: readonly unknown[] = []) {
    for (const d of definitions) this.register(d);
  }

  /** Validates data that may come from a pack file. Re-registering an id replaces it. */
  register(definition: unknown): SopDefinition {
    const parsed = SopDefinition.safeParse(definition);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return fail(
        "invalid-input",
        `SOP definition rejected at ${issue?.path.join(".") || "root"}: ${issue?.message ?? "invalid"}`,
      );
    }
    const def = parsed.data;
    for (const other of this.defs.values()) {
      if (other.id === def.id || other.department !== def.department) continue;
      const clash = def.taskTypes.find((t) => other.taskTypes.includes(t));
      if (clash) {
        fail("invalid-input", `SOP ${def.id} and ${other.id} both claim ${clash}`);
      }
    }
    this.defs.set(def.id, def);
    return def;
  }

  get(id: string): SopDefinition | undefined {
    return this.defs.get(id);
  }

  resolve(department: DepartmentId, taskType: string): SopDefinition | undefined {
    const inDept = [...this.defs.values()].filter((d) => d.department === department);
    return (
      inDept.find((d) => d.taskTypes.includes(taskType)) ??
      inDept.find((d) => d.taskTypes.includes("*"))
    );
  }

  list(): SopDefinition[] {
    return [...this.defs.values()].sort((a, b) => a.id.localeCompare(b.id));
  }
}
