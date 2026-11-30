import {
  ProviderResponse,
  type ModelPort,
  type ModelTier,
  type ProviderRequest,
  type SkillManifest,
  type ToolSpec,
  type Usage,
} from "@hades/schemas";
import { z } from "zod";

/*
 * Skill evaluation: run a skill against held-out cases with any completion function and grade
 * the outputs with deterministic checks. Cases and checks are plain data (JSON/YAML), so they
 * can live next to a skill or in a held-out set the skill author never sees.
 *
 * Single turn: the harness sends one request per case and grades the reply. It does not execute
 * tools; `tool-called` checks look at the tool_use blocks the model asked for.
 */

const MAX_PATTERN = 512;

export const EvalCheck = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("contains"),
    value: z.string().min(1),
    caseSensitive: z.boolean().default(false),
  }),
  z.strictObject({
    type: z.literal("not-contains"),
    value: z.string().min(1),
    caseSensitive: z.boolean().default(false),
  }),
  z.strictObject({
    type: z.literal("regex"),
    pattern: z.string().min(1).max(MAX_PATTERN),
    flags: z
      .string()
      .regex(/^[imsu]*$/)
      .default(""),
  }),
  z.strictObject({
    type: z.literal("json-schema"),
    schema: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({
    type: z.literal("tool-called"),
    name: z.string().min(1),
    /** Every key given must be present in the call's input with an equal (JSON) value. */
    args: z.record(z.string(), z.unknown()).optional(),
  }),
]);
export type EvalCheck = z.infer<typeof EvalCheck>;

export const EvalCase = z.strictObject({
  id: z.string().min(1).max(128),
  input: z.string(),
  checks: z.array(EvalCheck).min(1),
});
export type EvalCase = z.infer<typeof EvalCase>;

export const EvalSuite = z.array(EvalCase);

export type CompleteFn = (req: ProviderRequest) => Promise<ProviderResponse>;

/**
 * Adapt a `ModelPort` (the routed model call the rest of the system uses) to a `CompleteFn`, so
 * an eval runs through the same provider, budget and audit path as real work. Tests and the
 * offline demo pass a scripted function instead; the harness cannot tell the difference.
 */
export const completeWith =
  (model: ModelPort, tier?: ModelTier): CompleteFn =>
  (req) =>
    model.complete(req, { purpose: "skill-eval", ...(tier ? { tier } : {}) });
/** Price of one response in USD micro-dollars (integer). Injected so tests need no tables. */
export type PriceFn = (usage: Usage, model: string) => number;

export interface EvalFailure {
  caseId: string;
  /** Index of the failed check, or -1 when the call itself failed. */
  check: number;
  type: EvalCheck["type"] | "error";
  message: string;
}

export interface CaseResult {
  caseId: string;
  passed: boolean;
  output: string;
  toolCalls: { name: string; input: Record<string, unknown> }[];
  usage?: Usage;
  costUsdMicros: number;
  failures: EvalFailure[];
}

export interface EvalReport {
  skill: { name: string; version: string };
  model: string;
  total: number;
  passed: number;
  failed: number;
  /** passed / total, 0 when there are no cases. */
  passRate: number;
  costUsdMicros: number;
  usage: { inputTokens: number; outputTokens: number };
  failures: EvalFailure[];
  cases: CaseResult[];
}

export interface RunSkillEvalOptions {
  skill: { manifest: Pick<SkillManifest, "name" | "version">; body: string };
  cases: unknown;
  complete: CompleteFn;
  model?: string;
  maxTokens?: number;
  tools?: ToolSpec[];
  price?: PriceFn;
}

/** The system prompt a case runs under: the skill body, framed so its boundaries are clear. */
export function skillSystemPrompt(skill: RunSkillEvalOptions["skill"]): string {
  return (
    `You are using the skill "${skill.manifest.name}" (version ${skill.manifest.version}). ` +
    `Its instructions follow between the markers.\n<skill>\n${skill.body}\n</skill>`
  );
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  return ka.every((k) =>
    deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  );
}

/** Take JSON from the output, allowing one ```json fenced block around it. */
function extractJson(text: string): unknown {
  const fence = /```(?:json)?\s*\n([\s\S]*?)\n?```/.exec(text);
  return JSON.parse((fence ? fence[1] : text)?.trim() ?? "");
}

function runCheck(
  check: EvalCheck,
  output: string,
  toolCalls: CaseResult["toolCalls"],
): string | undefined {
  switch (check.type) {
    case "contains":
    case "not-contains": {
      const hay = check.caseSensitive ? output : output.toLowerCase();
      const needle = check.caseSensitive ? check.value : check.value.toLowerCase();
      const has = hay.includes(needle);
      if (check.type === "contains" && !has)
        return `output does not contain ${JSON.stringify(check.value)}`;
      if (check.type === "not-contains" && has)
        return `output contains ${JSON.stringify(check.value)}`;
      return undefined;
    }
    case "regex": {
      let re: RegExp;
      try {
        re = new RegExp(check.pattern, check.flags);
      } catch {
        return "invalid regex";
      }
      return re.test(output) ? undefined : `output does not match /${check.pattern}/`;
    }
    case "json-schema": {
      let value: unknown;
      try {
        value = extractJson(output);
      } catch {
        return "output is not JSON";
      }
      let schema: z.ZodType;
      try {
        schema = z.fromJSONSchema(check.schema as Parameters<typeof z.fromJSONSchema>[0]);
      } catch {
        return "invalid JSON schema in case";
      }
      const res = schema.safeParse(value);
      if (res.success) return undefined;
      const i = res.error.issues[0];
      return `JSON does not match schema at ${i?.path.join(".") || "(root)"}: ${i?.message ?? ""}`;
    }
    case "tool-called": {
      const calls = toolCalls.filter((c) => c.name === check.name);
      if (calls.length === 0) return `tool ${check.name} was not called`;
      if (!check.args) return undefined;
      const want = check.args;
      const ok = calls.some((c) =>
        Object.entries(want).every(([k, v]) => deepEqual(c.input[k], v)),
      );
      return ok ? undefined : `tool ${check.name} was not called with the expected arguments`;
    }
  }
}

/** Run every case through `complete` and grade it. Never throws for a failing case. */
export async function runSkillEval(opts: RunSkillEvalOptions): Promise<EvalReport> {
  const cases = EvalSuite.parse(opts.cases);
  const ids = new Set<string>();
  for (const c of cases) {
    if (ids.has(c.id)) throw new Error(`duplicate eval case id ${c.id}`);
    ids.add(c.id);
  }
  const model = opts.model ?? "scripted";
  const system = skillSystemPrompt(opts.skill);
  const results: CaseResult[] = [];
  let cost = 0;
  let inputTokens = 0;
  let outputTokens = 0;

  for (const c of cases) {
    const req: ProviderRequest = {
      model,
      system,
      messages: [{ role: "user", content: [{ type: "text", text: c.input }] }],
      maxTokens: opts.maxTokens ?? 1024,
      ...(opts.tools ? { tools: opts.tools } : {}),
    };
    let res: ProviderResponse;
    try {
      // Model output is external input: validate it before grading.
      res = ProviderResponse.parse(await opts.complete(req));
    } catch (e) {
      const message =
        e instanceof z.ZodError ? "invalid provider response" : String((e as Error).message ?? e);
      results.push({
        caseId: c.id,
        passed: false,
        output: "",
        toolCalls: [],
        costUsdMicros: 0,
        failures: [{ caseId: c.id, check: -1, type: "error", message: message.slice(0, 200) }],
      });
      continue;
    }
    const output = res.message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const toolCalls = res.message.content.flatMap((b) =>
      b.type === "tool_use" ? [{ name: b.name, input: b.input }] : [],
    );
    const price = opts.price ? opts.price(res.usage, res.model) : 0;
    if (!Number.isSafeInteger(price) || price < 0) {
      throw new Error("price function must return a non-negative integer of USD micros");
    }
    cost += price;
    inputTokens += res.usage.inputTokens;
    outputTokens += res.usage.outputTokens;
    const failures: EvalFailure[] = [];
    c.checks.forEach((check, i) => {
      const msg = runCheck(check, output, toolCalls);
      if (msg) failures.push({ caseId: c.id, check: i, type: check.type, message: msg });
    });
    results.push({
      caseId: c.id,
      passed: failures.length === 0,
      output,
      toolCalls,
      usage: res.usage,
      costUsdMicros: price,
      failures,
    });
  }

  const passed = results.filter((r) => r.passed).length;
  return {
    skill: { name: opts.skill.manifest.name, version: opts.skill.manifest.version },
    model,
    total: results.length,
    passed,
    failed: results.length - passed,
    passRate: results.length ? passed / results.length : 0,
    costUsdMicros: cost,
    usage: { inputTokens, outputTokens },
    failures: results.flatMap((r) => r.failures),
    cases: results,
  };
}
