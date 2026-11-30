/** Chart-of-accounts helpers: natural ordering of codes and the parent/child forest. */
import { cmp } from "./dates";
import type { Account } from "./types";

const chunks = (s: string): string[] => s.match(/\d+|\D+/g) ?? [];
const isDigits = (s: string): boolean => /^\d/.test(s);

/** Natural order: "2" before "10", "4100" before "4100.1". Ties fall back to plain comparison. */
export function compareCodes(a: string, b: string): number {
  const x = chunks(a);
  const y = chunks(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const p = x[i] ?? "";
    const q = y[i] ?? "";
    if (isDigits(p) && isDigits(q)) {
      const d = BigInt(p) - BigInt(q);
      if (d !== 0n) return d < 0n ? -1 : 1;
    } else {
      const c = cmp(p, q);
      if (c !== 0) return c;
    }
  }
  return x.length - y.length || cmp(a, b);
}

export const compareAccounts = (a: Account, b: Account): number =>
  compareCodes(a.code, b.code) || cmp(a.id, b.id);

export interface AccountNode {
  readonly account: Account;
  readonly children: AccountNode[];
}

/** Roots of the chart with their descendants, every level sorted by code. */
export function buildForest(accounts: readonly Account[]): AccountNode[] {
  const nodes = new Map<string, AccountNode>();
  for (const a of accounts) nodes.set(a.id, { account: a, children: [] });
  const roots: AccountNode[] = [];
  for (const a of accounts) {
    const node = nodes.get(a.id);
    if (!node) continue;
    const parent = a.parent !== undefined ? nodes.get(a.parent) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const sort = (list: AccountNode[]): void => {
    list.sort((p, q) => compareAccounts(p.account, q.account));
    for (const n of list) sort(n.children);
  };
  sort(roots);
  return roots;
}
