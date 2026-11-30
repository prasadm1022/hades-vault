/**
 * Spend accumulators and burn-rate projection. All amounts are integer USD micro-dollars.
 * This is an in-memory view for budget checks inside the runtime; the durable ledger is
 * @hades/finance's job.
 */
export interface SpendRecord {
  runId: string;
  employeeId: string;
  departmentId?: string;
  at: Date;
  usdMicros: number;
}

const assertMicros = (n: number): void => {
  if (!Number.isSafeInteger(n) || n < 0)
    throw new RangeError(`usdMicros must be a non-negative safe integer, got ${n}`);
};

/** "YYYY-MM" in UTC. Months are bucketed in UTC so totals do not depend on the host timezone. */
export const monthKey = (d: Date): string => d.toISOString().slice(0, 7);

const bump = (m: Map<string, number>, k: string, v: number): void => {
  const next = (m.get(k) ?? 0) + v;
  if (!Number.isSafeInteger(next)) throw new RangeError("spend total exceeds safe integer range");
  m.set(k, next);
};

export class SpendLedger {
  private readonly run = new Map<string, number>();
  private readonly employee = new Map<string, number>();
  private readonly department = new Map<string, number>();
  private readonly month = new Map<string, number>();
  /** Per-employee and per-department totals within a month: key `${id}@${YYYY-MM}`. */
  private readonly employeeMonth = new Map<string, number>();
  private readonly departmentMonth = new Map<string, number>();

  record(r: SpendRecord): void {
    assertMicros(r.usdMicros);
    const mk = monthKey(r.at);
    bump(this.run, r.runId, r.usdMicros);
    bump(this.employee, r.employeeId, r.usdMicros);
    bump(this.month, mk, r.usdMicros);
    bump(this.employeeMonth, `${r.employeeId}@${mk}`, r.usdMicros);
    if (r.departmentId) {
      bump(this.department, r.departmentId, r.usdMicros);
      bump(this.departmentMonth, `${r.departmentId}@${mk}`, r.usdMicros);
    }
  }

  byRun(runId: string): number {
    return this.run.get(runId) ?? 0;
  }
  byEmployee(employeeId: string, month?: string): number {
    return (
      (month ? this.employeeMonth.get(`${employeeId}@${month}`) : this.employee.get(employeeId)) ??
      0
    );
  }
  byDepartment(departmentId: string, month?: string): number {
    return (
      (month
        ? this.departmentMonth.get(`${departmentId}@${month}`)
        : this.department.get(departmentId)) ?? 0
    );
  }
  byMonth(month: string): number {
    return this.month.get(month) ?? 0;
  }
}

/** Milliseconds in the UTC month containing `d`, and the month's start. */
export function monthBounds(d: Date): { start: Date; end: Date } {
  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
  return { start, end };
}

/**
 * Linear projection of month-end spend from spend so far:
 * projected = spent * monthLength / elapsed, in integer math (rounded up). At the very start of a
 * month (elapsed < minElapsedMs) the projection is just `spent`, to avoid dividing by ~0.
 */
export function projectMonthEnd(
  spentMicros: number,
  now: Date,
  minElapsedMs = 60 * 60 * 1000,
): number {
  assertMicros(spentMicros);
  const { start, end } = monthBounds(now);
  const elapsed = BigInt(Math.max(0, now.getTime() - start.getTime()));
  const length = BigInt(end.getTime() - start.getTime());
  if (elapsed < BigInt(minElapsedMs)) return spentMicros;
  const projected = (BigInt(spentMicros) * length + elapsed - 1n) / elapsed;
  return Number(projected);
}

export interface BudgetCheck {
  spentMicros: number;
  projectedMicros: number;
  capMicros: number;
  /** Already at or over the cap. */
  overCap: boolean;
  /** On the current burn rate the month will end over the cap. */
  willExceed: boolean;
  /** What is left of the cap this month (never negative). */
  remainingMicros: number;
}

/** Feeds budget checks: org can refuse or warn before a run starts, using the burn rate. */
export function checkMonthlyBudget(spentMicros: number, capMicros: number, now: Date): BudgetCheck {
  assertMicros(capMicros);
  const projectedMicros = projectMonthEnd(spentMicros, now);
  return {
    spentMicros,
    projectedMicros,
    capMicros,
    overCap: spentMicros >= capMicros,
    willExceed: projectedMicros > capMicros,
    remainingMicros: Math.max(0, capMicros - spentMicros),
  };
}
