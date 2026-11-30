/** Small text renderers shared by the commands. Everything printed from stored text goes through `clean`. */
import type { ApprovalCard } from "@hades/schemas";
import { clean } from "./io";

export function table(headers: string[], rows: string[][]): string {
  const cells = [headers, ...rows].map((r) => r.map((c) => clean(c).replace(/\s+/g, " ")));
  const widths = headers.map((_, i) => Math.max(...cells.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]): string =>
    r
      .map((c, i) => c.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  return [line(cells[0] as string[]), ...cells.slice(1).map(line)].join("\n");
}

export const rel = (iso: string, now: Date): string => {
  const ms = Date.parse(iso) - now.getTime();
  if (!Number.isFinite(ms)) return iso;
  const m = Math.floor(Math.abs(ms) / 60_000);
  const t =
    m < 60
      ? `${m} min`
      : m < 2880
        ? `${Math.floor(m / 60)} h ${m % 60} min`
        : `${Math.floor(m / 1440)} days`;
  return ms >= 0 ? `in ${t}` : `${t} ago`;
};

/** A card as the vault restated it: title, summary and facts exactly, with terminal-safe characters. */
export function renderCard(c: ApprovalCard, now: Date): string {
  const facts = Object.entries(c.facts).map(([k, v]) => `    ${clean(k)}: ${clean(v)}`);
  return [
    `${clean(c.title)}  [${c.id}]`,
    `  ${clean(c.summary)}`,
    ...(facts.length ? ["  Facts (restated by the vault):", ...facts] : []),
    `  kind ${c.kind}, class ${c.actionClass ?? "none"}, requested by ${clean(c.requestedBy)}`,
    `  status ${c.status}, expires ${c.expiresAt} (${rel(c.expiresAt, now)})`,
    `  needs ${c.requires.stepUp ? "a presence check" : "no presence check"}${c.requires.secondApprover ? " and a second approver" : ""}`,
  ].join("\n");
}

export const count = <T>(items: readonly T[], key: (t: T) => string): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const i of items) out[key(i)] = (out[key(i)] ?? 0) + 1;
  return out;
};

export const countsText = (c: Record<string, number>): string =>
  Object.entries(c)
    .map(([k, v]) => `${v} ${k}`)
    .join(", ") || "none";
