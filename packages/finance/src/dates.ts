/**
 * Calendar dates and months as plain ISO strings ("2026-10-31", "2026-10"). No Date objects, so
 * nothing depends on the machine's time zone, and string comparison is chronological because the
 * year is always four digits.
 */

const MIN_YEAR = 1900;
const MAX_YEAR = 2999;

const isLeap = (y: number): boolean => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

export const daysInMonth = (year: number, month: number): number => {
  if (month === 2) return isLeap(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
};

/** True for a real calendar date written YYYY-MM-DD (years 1900 to 2999). */
export function isValidDate(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  return y >= MIN_YEAR && y <= MAX_YEAR && mo >= 1 && mo <= 12 && d >= 1 && d <= daysInMonth(y, mo);
}

/** True for a month written YYYY-MM (years 1900 to 2999). */
export function isValidPeriod(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const m = /^(\d{4})-(\d{2})$/.exec(s);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  return y >= MIN_YEAR && y <= MAX_YEAR && mo >= 1 && mo <= 12;
}

/** The month a date falls in. */
export const periodOf = (date: string): string => date.slice(0, 7);

export const periodStart = (period: string): string => `${period}-01`;

export function periodEnd(period: string): string {
  const y = Number(period.slice(0, 4));
  const m = Number(period.slice(5, 7));
  return `${period}-${String(daysInMonth(y, m)).padStart(2, "0")}`;
}

export function nextPeriod(period: string): string {
  const y = Number(period.slice(0, 4));
  const m = Number(period.slice(5, 7));
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  if (!isValidPeriod(next)) throw new RangeError(`no month after ${period}`);
  return next;
}

export function prevPeriod(period: string): string {
  const y = Number(period.slice(0, 4));
  const m = Number(period.slice(5, 7));
  const prev = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
  if (!isValidPeriod(prev)) throw new RangeError(`no month before ${period}`);
  return prev;
}

/** Code-unit string comparison: stable across machines and locales. */
export const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
