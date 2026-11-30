// SPDX-License-Identifier: MIT
// Copyright (c) hades-vault contributors. Written from scratch for this repository.

import { canonicalTimestamp, type ClosedTrade } from "./types";

/**
 * Settlement, for the learning plane. A closed trade carries `settledAt`: the time its outcome
 * counts as final (the close plus the broker's settlement lag). A trading lesson drawn from a
 * trade may not unlock before that time (`Lesson.unlocksAt` in @hades/schemas), so nobody learns
 * from a result that could still change. These helpers only compare times; they hold no state.
 */

/** True when the trade's outcome is final at `asOf` (inclusive). */
export function isSettled(trade: Pick<ClosedTrade, "settledAt">, asOf: string): boolean {
  return trade.settledAt <= canonicalTimestamp(asOf, "asOf");
}

/** The closed trades that are final at `asOf`, in the order given. */
export function settledTrades(trades: readonly ClosedTrade[], asOf: string): ClosedTrade[] {
  const t = canonicalTimestamp(asOf, "asOf");
  return trades.filter((x) => x.settledAt <= t);
}

/**
 * When a lesson drawn from these trades may unlock: the latest `settledAt` among them, so the
 * lesson waits for the last trade it depends on. Undefined for no trades. The value is a
 * canonical UTC timestamp, accepted as `Lesson.unlocksAt`.
 */
export function lessonUnlocksAt(
  trades: readonly Pick<ClosedTrade, "settledAt">[],
): string | undefined {
  let latest: string | undefined;
  for (const t of trades) if (latest === undefined || t.settledAt > latest) latest = t.settledAt;
  return latest;
}
