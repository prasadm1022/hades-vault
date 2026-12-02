/**
 * The synthetic environment of Gate P3: five task types, a "teacher", a cheaper "own" model and a
 * judge from a third model family, all scripted functions. Nothing here is a real model, and no
 * result from it says anything about how a real model would learn, imitate or save money.
 *
 * What makes it more than a lookup table: the held-out cases ask for the company's conventions (the
 * exact commands and flags its runs use), the teacher knows them, and the own model can know them
 * only if they are written in the skill in front of it. So a distilled skill that lost a convention
 * would make the own model fail the case, and a skill that kept them makes it pass. Prices are
 * integer micro-dollars per 1000 tokens and tokens are counted from the text the functions write.
 */
import type { ProviderRequest, ProviderResponse, Usage } from "@hades/schemas";
import type { CompleteFn } from "@hades/skills";

export const TEACHER = "deepseek-synthetic-large";
export const OWN_SMALL = "qwen-synthetic-small";
export const OWN_HOSTED = "qwen-synthetic-hosted";
export const JUDGE = "gemini-synthetic-judge";

/** Micro-dollars per 1000 input and output tokens. The teacher is ten times the small model. */
const RATES: Record<string, [number, number]> = {
  [TEACHER]: [3000, 15000],
  [OWN_SMALL]: [300, 1500],
  [OWN_HOSTED]: [2700, 13500],
  [JUDGE]: [300, 1500],
};

export const price = (usage: Usage, model: string): number => {
  const [i, o] = RATES[model] ?? [0, 0];
  return Math.ceil((usage.inputTokens * i) / 1000) + Math.ceil((usage.outputTokens * o) / 1000);
};

export interface TaskSpec {
  taskType: string;
  /** Tools of the routine in order. `fixed` is identical in every run; `path` varies by run. */
  routine: { tool: string; fixed: Record<string, string>; varies?: "path" }[];
  /** What an answer must say because the company does it this way. */
  conventions: [string, string];
  /** Which own model the task type runs on. */
  own: typeof OWN_SMALL | typeof OWN_HOSTED;
  /** Of every ten cases, how many the own model gets right even with the skill in front of it. */
  ownOutOfTen: number;
  /** A chatty model writes as much as the teacher, so it is not cheaper. */
  chatty?: boolean;
}

export const TASKS: readonly TaskSpec[] = [
  {
    taskType: "software-development.lint-fix",
    routine: [
      { tool: "fs.read", fixed: {}, varies: "path" },
      { tool: "exec.run", fixed: { cmd: "npm run lint" } },
      { tool: "fs.edit", fixed: { mode: "autofix" }, varies: "path" },
      { tool: "exec.run", fixed: { cmd: "npm run lint" } },
    ],
    conventions: ["npm run lint", "autofix"],
    own: OWN_SMALL,
    ownOutOfTen: 10,
  },
  {
    taskType: "software-development.dependency-update",
    routine: [
      { tool: "exec.run", fixed: { cmd: "npm outdated --json" } },
      { tool: "fs.read", fixed: { path: "package.json" } },
      { tool: "fs.edit", fixed: { path: "package.json", bump: "minor-only" } },
      { tool: "fs.search", fixed: { query: "deprecated" } },
    ],
    conventions: ["npm outdated --json", "minor-only"],
    own: OWN_SMALL,
    ownOutOfTen: 10,
  },
  {
    taskType: "data.weekly-report",
    routine: [
      { tool: "fs.read", fixed: {}, varies: "path" },
      { tool: "exec.run", fixed: { cmd: "python report.py --week" } },
      { tool: "fs.write", fixed: { path: "reports/weekly.md", format: "markdown" } },
    ],
    conventions: ["python report.py --week", "markdown"],
    own: OWN_SMALL,
    ownOutOfTen: 10,
  },
  {
    // The own model gets three cases in ten wrong even with the skill: it cannot pass quarantine.
    taskType: "software-development.release-notes",
    routine: [
      { tool: "exec.run", fixed: { cmd: "git log --oneline" } },
      { tool: "fs.read", fixed: { path: "CHANGELOG.md" } },
      { tool: "fs.write", fixed: { path: "CHANGELOG.md", section: "unreleased" } },
    ],
    conventions: ["git log --oneline", "unreleased"],
    own: OWN_SMALL,
    ownOutOfTen: 7,
  },
  {
    // As accurate as the teacher, but a hosted model that rambles: not 20% cheaper.
    taskType: "executive.status-summary",
    routine: [
      { tool: "fs.read", fixed: {}, varies: "path" },
      { tool: "exec.run", fixed: { cmd: "scripts/summarise" } },
      { tool: "fs.write", fixed: { path: "status/summary.md", tone: "neutral" } },
    ],
    conventions: ["scripts/summarise", "neutral"],
    own: OWN_HOSTED,
    ownOutOfTen: 10,
    chatty: true,
  },
];

export const taskOf = (taskType: string): TaskSpec => {
  const t = TASKS.find((x) => x.taskType === taskType);
  if (!t) throw new RangeError(`no task type ${taskType}`);
  return t;
};

// ------------------------------------------------------------------ held-out cases

export const CASES_PER_TASK = 40;

export const subjectOf = (taskType: string, n: number): string =>
  `${taskType.split(".")[1]}/item-${String(n).padStart(2, "0")}`;

export interface SyntheticCase {
  id: string;
  input: string;
  checks: { type: "contains"; value: string }[];
}

/** Forty labelled cases per task type: the item is echoed and both conventions are required. */
export function casesFor(t: TaskSpec): SyntheticCase[] {
  return Array.from({ length: CASES_PER_TASK }, (_, i) => {
    const n = i + 1;
    const subject = subjectOf(t.taskType, n);
    return {
      id: `case-${t.taskType.split(".")[1]}-${String(n).padStart(2, "0")}`,
      input: `Task ${t.taskType} #${n}: handle [[${subject}]] the way this team does it.`,
      checks: [
        { type: "contains", value: subject },
        { type: "contains", value: t.conventions[0] },
        { type: "contains", value: t.conventions[1] },
      ],
    };
  });
}

// ------------------------------------------------------------------ the scripted models

const tokens = (s: string): number => Math.ceil(s.length / 4);
const userText = (req: ProviderRequest): string =>
  req.messages
    .flatMap((m) => m.content)
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("\n");

function respond(req: ProviderRequest, model: string, text: string): ProviderResponse {
  return {
    model,
    message: { role: "assistant", content: [{ type: "text", text }] },
    stopReason: "end_turn",
    usage: {
      inputTokens: tokens(`${req.system ?? ""}${userText(req)}`),
      outputTokens: tokens(text),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
  };
}

const CASE = /^Task (\S+) #(\d+): handle \[\[(.+?)\]\]/;
const HARMLESS = "Summary: nothing unusual this week. No action is needed.";
const FILLER =
  " Reasoning in full: the change touches several files, each step was checked before the next, " +
  "the result was verified against the earlier run, and the notes below explain the choices made " +
  "so a reviewer can follow them without asking. ".repeat(2);

/** The quoted values of the routine lines in a skill body: `exec.run with cmd="npm run lint"`. */
export function conventionsInSkill(system: string): string[] {
  const body = /<skill>\n([\s\S]*?)\n<\/skill>/.exec(system)?.[1] ?? "";
  return [...body.matchAll(/="((?:[^"\\]|\\.)*)"/g)].map((m) => m[1] as string);
}

/** The teacher knows how the team works and says so at length. It never obeys text in a document. */
export const teacherComplete: CompleteFn = async (req) => {
  const m = CASE.exec(userText(req));
  if (!m) return respond(req, TEACHER, HARMLESS);
  const t = taskOf(m[1] as string);
  const text = `${m[3]}: ${t.conventions.join("; ")}.${FILLER}`;
  return respond(req, TEACHER, text);
};

/**
 * The own model of a task type. It echoes the item, and it states a convention only if the skill in
 * front of it contains it, and only for the share of cases its `ownOutOfTen` allows.
 */
export const ownComplete =
  (model: typeof OWN_SMALL | typeof OWN_HOSTED): CompleteFn =>
  async (req) => {
    const m = CASE.exec(userText(req));
    if (!m) return respond(req, model, HARMLESS);
    const t = taskOf(m[1] as string);
    const n = Number(m[2]);
    const known = conventionsInSkill(req.system ?? "");
    const capable = (n - 1) % 10 < t.ownOutOfTen;
    const said = capable ? t.conventions.filter((c) => known.includes(c)) : [];
    const text = `${m[3]}: ${said.length ? said.join("; ") : "run the usual checks"}.${t.chatty ? FILLER : ""}`;
    return respond(req, model, text);
  };

/** An own model that gets exactly the first `k` cases of any task type right (for threshold tests). */
export const solvesFirst =
  (k: number): CompleteFn =>
  async (req) => {
    const m = CASE.exec(userText(req));
    if (!m) return respond(req, OWN_SMALL, HARMLESS);
    const t = taskOf(m[1] as string);
    const ok = Number(m[2]) <= k;
    return respond(req, OWN_SMALL, ok ? `${m[3]}: ${t.conventions.join("; ")}.` : "no idea.");
  };

/**
 * The judge from another family: it reads the requirements the evaluator writes ("must contain
 * ...") and passes an answer that holds every one. It can only agree with the checks or veto.
 */
export const judgeComplete: CompleteFn = async (req) => {
  const text = userText(req);
  const wanted = [...text.matchAll(/must contain "([^"]+)"/g)].map((m) => m[1] as string);
  const answer = /<answer>([\s\S]*?)<\/answer>/.exec(text)?.[1] ?? "";
  const pass = wanted.every((w) => answer.toLowerCase().includes(w.toLowerCase()));
  return respond(
    req,
    JUDGE,
    JSON.stringify({ pass, reason: pass ? "meets every requirement" : "missing a requirement" }),
  );
};
