import { canonicalJson, type ClockPort, type GraduationLevel, type Money } from "@hades/schemas";
import type { LearningStore } from "./store";
import { bpOf, formatBp, formatUsdMicros } from "./util";

/*
 * HV-080: the monthly teacher-dependence report. Per task type: how much work the teacher still does
 * (by runs and by cost), what it costs, how often runs pass, and where the employees stand on the
 * graduation ladder. Review, judge and audit spend are metered on their own lines: moving work off
 * the teacher is only a saving if the checking it needs is counted too.
 *
 * Money is integer USD micro-dollars carried as decimal strings; rates are integer basis points.
 */

export type Tier = "teacher" | "specialist" | "own";

export interface TaskTypeRow {
  taskType: string;
  runs: Record<Tier, number> & { total: number };
  /** Share of runs the teacher did, in basis points. */
  teacherRunShareBp: number;
  /** Share of execution cost the teacher accounts for, in basis points. */
  teacherCostShareBp: number;
  /** What the runs themselves cost. */
  executionCost: Record<Tier, Money> & { total: Money };
  /** Model spend on checking the work. Not part of execution cost. */
  reviewSpend: { review: Money; judge: Money; audit: Money; total: Money };
  /** Share of runs that succeeded, in basis points; null when the tier did no runs. */
  passRateBp: Record<Tier, number | null>;
  /** Employees per graduation level for this task type. */
  graduation: Record<GraduationLevel, number>;
}

export interface DependenceReport {
  /** `YYYY-MM`, UTC. */
  period: string;
  generatedAt: string;
  taskTypes: TaskTypeRow[];
  totals: Omit<TaskTypeRow, "taskType" | "graduation"> & {
    graduation: Record<GraduationLevel, number>;
  };
}

const usd = (micros: bigint): Money => ({
  amountMinor: micros.toString(),
  currency: "USD",
  scale: 6,
});
const TIERS: readonly Tier[] = ["teacher", "specialist", "own"];
const LEVELS: readonly GraduationLevel[] = ["G0", "G1", "G2", "G3"];

function bounds(period: string): [number, number] {
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12)
    throw new TypeError(`period must be YYYY-MM, got ${period}`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  return [Date.UTC(y, mo - 1, 1), Date.UTC(y, mo, 1)];
}

interface Acc {
  runs: Record<Tier, number>;
  ok: Record<Tier, number>;
  cost: Record<Tier, bigint>;
  spend: { review: bigint; judge: bigint; audit: bigint };
  grad: Record<GraduationLevel, number>;
}
const blank = (): Acc => ({
  runs: { teacher: 0, specialist: 0, own: 0 },
  ok: { teacher: 0, specialist: 0, own: 0 },
  cost: { teacher: 0n, specialist: 0n, own: 0n },
  spend: { review: 0n, judge: 0n, audit: 0n },
  grad: { G0: 0, G1: 0, G2: 0, G3: 0 },
});

function row(a: Acc): Omit<TaskTypeRow, "taskType"> {
  const total = a.runs.teacher + a.runs.specialist + a.runs.own;
  const cost = a.cost.teacher + a.cost.specialist + a.cost.own;
  const costBp = cost === 0n ? 0 : Number((a.cost.teacher * 10_000n + cost / 2n) / cost);
  const spend = a.spend.review + a.spend.judge + a.spend.audit;
  return {
    runs: { ...a.runs, total },
    teacherRunShareBp: bpOf(a.runs.teacher, total),
    teacherCostShareBp: costBp,
    executionCost: {
      teacher: usd(a.cost.teacher),
      specialist: usd(a.cost.specialist),
      own: usd(a.cost.own),
      total: usd(cost),
    },
    reviewSpend: {
      review: usd(a.spend.review),
      judge: usd(a.spend.judge),
      audit: usd(a.spend.audit),
      total: usd(spend),
    },
    passRateBp: Object.fromEntries(
      TIERS.map((t) => [t, a.runs[t] ? bpOf(a.ok[t], a.runs[t]) : null]),
    ) as Record<Tier, number | null>,
    graduation: { ...a.grad },
  };
}

export function buildDependenceReport(
  store: LearningStore,
  clock: ClockPort,
  period: string,
): DependenceReport {
  const [from, to] = bounds(period);
  const by = new Map<string, Acc>();
  const get = (t: string): Acc => {
    let a = by.get(t);
    if (!a) by.set(t, (a = blank()));
    return a;
  };
  for (const t of store.traces.list()) {
    const at = Date.parse(t.startedAt);
    if (at < from || at >= to) continue;
    const a = get(t.taskType);
    a.runs[t.executorKind]++;
    if (t.outcome === "success") a.ok[t.executorKind]++;
    a.cost[t.executorKind] += BigInt(t.costUsdMicros);
  }
  for (const s of store.spend.list()) {
    const at = Date.parse(s.at);
    if (at < from || at >= to) continue;
    if (s.category === "review" || s.category === "judge" || s.category === "audit")
      get(s.taskType).spend[s.category] += BigInt(s.usdMicros);
  }
  for (const g of store.graduations.list()) get(g.taskType).grad[g.level]++;

  const taskTypes = [...by.keys()].sort().map((t) => ({ taskType: t, ...row(by.get(t) as Acc) }));
  const all = blank();
  for (const a of by.values()) {
    for (const t of TIERS) {
      all.runs[t] += a.runs[t];
      all.ok[t] += a.ok[t];
      all.cost[t] += a.cost[t];
    }
    all.spend.review += a.spend.review;
    all.spend.judge += a.spend.judge;
    all.spend.audit += a.spend.audit;
    for (const l of LEVELS) all.grad[l] += a.grad[l];
  }
  return { period, generatedAt: clock.now().toISOString(), taskTypes, totals: row(all) };
}

const m = (x: Money): string => formatUsdMicros(x.amountMinor);
const pct = (bp: number | null): string => (bp === null ? "n/a" : formatBp(bp));

export function renderMarkdown(r: DependenceReport): string {
  const lines: string[] = [
    `# Teacher dependence, ${r.period}`,
    "",
    `Generated ${r.generatedAt}. Money is USD. Execution cost is what the runs cost; review spend is the model spend on checking them (reviewers, judges, audits) and is metered separately.`,
    "",
    "## By task type",
    "",
    "| Task type | Runs (teacher / specialist / own) | Teacher share of runs | Teacher share of cost | Pass rate (teacher / own) | Employees (G0 / G1 / G2 / G3) |",
    "| --- | --- | --- | --- | --- | --- |",
    ...r.taskTypes.map(
      (t) =>
        `| ${t.taskType} | ${t.runs.teacher} / ${t.runs.specialist} / ${t.runs.own} | ${pct(t.teacherRunShareBp)} | ${pct(t.teacherCostShareBp)} | ${pct(t.passRateBp.teacher)} / ${pct(t.passRateBp.own)} | ${t.graduation.G0} / ${t.graduation.G1} / ${t.graduation.G2} / ${t.graduation.G3} |`,
    ),
    "",
    "## Cost",
    "",
    "| Task type | Teacher | Specialist | Own | Execution total |",
    "| --- | --- | --- | --- | --- |",
    ...r.taskTypes.map(
      (t) =>
        `| ${t.taskType} | ${m(t.executionCost.teacher)} | ${m(t.executionCost.specialist)} | ${m(t.executionCost.own)} | ${m(t.executionCost.total)} |`,
    ),
    `| **All** | ${m(r.totals.executionCost.teacher)} | ${m(r.totals.executionCost.specialist)} | ${m(r.totals.executionCost.own)} | ${m(r.totals.executionCost.total)} |`,
    "",
    "## Review spend (metered separately)",
    "",
    "| Task type | Review | Judge | Audit | Total |",
    "| --- | --- | --- | --- | --- |",
    ...r.taskTypes.map(
      (t) =>
        `| ${t.taskType} | ${m(t.reviewSpend.review)} | ${m(t.reviewSpend.judge)} | ${m(t.reviewSpend.audit)} | ${m(t.reviewSpend.total)} |`,
    ),
    `| **All** | ${m(r.totals.reviewSpend.review)} | ${m(r.totals.reviewSpend.judge)} | ${m(r.totals.reviewSpend.audit)} | ${m(r.totals.reviewSpend.total)} |`,
    "",
    `Overall the teacher did ${pct(r.totals.teacherRunShareBp)} of runs and ${pct(r.totals.teacherCostShareBp)} of execution cost.`,
    "",
  ];
  return lines.join("\n");
}

/** Stable JSON: sorted keys, no whitespace, so the same data always gives the same bytes. */
export const renderJson = (r: DependenceReport): string => canonicalJson(r);

/** The month's report as Markdown and JSON. */
export function generateReport(
  store: LearningStore,
  clock: ClockPort,
  period: string,
): { report: DependenceReport; markdown: string; json: string } {
  const report = buildDependenceReport(store, clock, period);
  return { report, markdown: renderMarkdown(report), json: renderJson(report) };
}
