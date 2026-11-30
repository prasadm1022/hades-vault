import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type NewEntry,
  Ledger,
  LedgerError,
  MAX_AMOUNT_MINOR,
  accountLedger,
  allocate,
  balanceSheet,
  trialBalance,
  unbalancedEntries,
} from "../src/index";
import { chartLedger, expectCode, fakeClock } from "./helpers";

/*
 * Property tests for the ledger engine. The seed is fixed, so every run sees the same cases and
 * a failure is reproducible; change the seed to explore other cases.
 *
 * The checks are written against the posted entries, not against the engine's own cached
 * balances, so they would catch the engine and its reports disagreeing with the books.
 */
const RUNS = { numRuns: 120, seed: 20261130 } as const;

/** Postable accounts of the small-business chart (the other two, revenue and opex, are headers). */
const ACCOUNTS = [
  "bank",
  "ar",
  "ap",
  "vat",
  "payroll-tax",
  "capital",
  "consulting",
  "products",
  "rent",
  "software",
  "office",
  "salaries",
  "employer-tax",
] as const;

const pad = (n: number): string => String(n).padStart(2, "0");

// Amounts stay under 10^37 so that a sum of four of them still fits one line (the limit is 10^38).
const amount = fc.oneof(
  { weight: 6, arbitrary: fc.bigInt({ min: 1n, max: 1_000_000n }) },
  { weight: 3, arbitrary: fc.bigInt({ min: 1n, max: 10n ** 30n }) },
  { weight: 1, arbitrary: fc.constantFrom(1n, 10n ** 37n) },
);
const account = fc.constantFrom(...ACCOUNTS);
const date = fc
  .record({ m: fc.integer({ min: 1, max: 12 }), d: fc.integer({ min: 1, max: 28 }) })
  .map(({ m, d }) => `2026-${pad(m)}-${pad(d)}`);

type Lines = NewEntry["lines"];

/** Lines that balance by construction: free debits, credits allocated to the same total. */
const balancedLines: fc.Arbitrary<Lines> = fc
  .record({
    debits: fc.array(fc.tuple(account, amount), { minLength: 1, maxLength: 4 }),
    creditAccounts: fc.array(account, { minLength: 1, maxLength: 4 }),
    weights: fc.array(fc.bigInt({ min: 1n, max: 1000n }), { minLength: 4, maxLength: 4 }),
  })
  .map(({ debits, creditAccounts, weights }) => {
    const total = debits.reduce((s, [, a]) => s + a, 0n);
    const shares = allocate(total, weights.slice(0, creditAccounts.length));
    return [
      ...debits.map(([acct, a]) => ({ account: acct, side: "debit" as const, amountMinor: a })),
      ...creditAccounts
        .map((acct, i) => ({
          account: acct,
          side: "credit" as const,
          amountMinor: shares[i] ?? 0n,
        }))
        .filter((l) => l.amountMinor > 0n),
    ];
  });

interface Planned {
  date: string;
  lines: Lines;
}
const planned: fc.Arbitrary<Planned[]> = fc.array(fc.record({ date, lines: balancedLines }), {
  minLength: 1,
  maxLength: 25,
});

/** Post a plan with stable ids (`e<index>`), optionally leaving one entry out. */
function build(plan: readonly Planned[], opts: { skip?: number } = {}): Ledger {
  const l = chartLedger();
  plan.forEach((e, i) => {
    if (i === opts.skip) return;
    l.post({ id: `e${i}`, date: e.date, memo: `entry ${i}`, lines: e.lines });
  });
  return l;
}

/** Debit-minus-credit per account straight from the entries, ignoring the engine's caches. */
function netOf(l: Ledger, to?: string): Map<string, bigint> {
  const net = new Map<string, bigint>();
  for (const e of l.entries()) {
    if (to !== undefined && e.date > to) continue;
    for (const x of e.lines) {
      net.set(
        x.account,
        (net.get(x.account) ?? 0n) + (x.side === "debit" ? x.amountMinor : -x.amountMinor),
      );
    }
  }
  return net;
}

const allBalances = (l: Ledger): Record<string, string> =>
  Object.fromEntries(l.accounts().map((a) => [a.id, l.balance(a.id).toString()]));

describe("property: every posted entry balances", () => {
  it("balanced input is always accepted, and every stored entry has equal debits and credits", () => {
    fc.assert(
      fc.property(planned, (plan) => {
        const l = build(plan);
        expect(l.entries()).toHaveLength(plan.length);
        for (const e of l.entries()) {
          let debit = 0n;
          let credit = 0n;
          for (const x of e.lines) {
            if (x.side === "debit") debit += x.amountMinor;
            else credit += x.amountMinor;
          }
          expect(debit).toBe(credit);
        }
        expect(unbalancedEntries(l.entries(), (id) => l.account(id))).toEqual([]);
        expect(l.verify()).toMatchObject({ ok: true, problems: [] });
      }),
      RUNS,
    );
  });

  it("an entry that is off by even one minor unit is refused and leaves no trace", () => {
    const off = fc
      .tuple(balancedLines, fc.nat(), fc.bigInt({ min: 1n, max: 1000n }))
      .map(([lines, pick, delta]) => {
        // Add `delta` to one line, so debits and credits differ by exactly that much.
        const i = pick % lines.length;
        return lines.map((x, j) => (j === i ? { ...x, amountMinor: x.amountMinor + delta } : x));
      });
    fc.assert(
      fc.property(planned, off, date, (plan, lines, d) => {
        const l = build(plan);
        const head = l.headHash();
        const count = l.records().length;
        const before = allBalances(l);
        expectCode(
          () => l.post({ id: "bad", date: d, memo: "off by a little", lines }),
          "UNBALANCED",
        );
        expect(l.headHash()).toBe(head);
        expect(l.records()).toHaveLength(count);
        expect(l.entry("bad")).toBeUndefined();
        expect(allBalances(l)).toEqual(before);
      }),
      RUNS,
    );
  });

  it("a one-sided or single-line entry is refused whatever the amounts", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(account, amount), { minLength: 1, maxLength: 5 }), (debits) => {
        const l = chartLedger();
        const lines: Lines = debits.map(([a, n]) => ({
          account: a,
          side: "debit",
          amountMinor: n,
        }));
        expect(() => l.post({ id: "x", date: "2026-03-01", memo: "one sided", lines })).toThrow(
          LedgerError,
        );
        expect(l.records().length).toBe(chartLedger().records().length);
      }),
      RUNS,
    );
  });

  it("the largest line the engine accepts still balances exactly, with no rounding", () => {
    const l = chartLedger();
    l.post({
      id: "max",
      date: "2026-03-01",
      memo: "largest line",
      lines: [
        { account: "bank", side: "debit", amountMinor: MAX_AMOUNT_MINOR },
        { account: "capital", side: "credit", amountMinor: MAX_AMOUNT_MINOR },
      ],
    });
    l.post({
      id: "one",
      date: "2026-03-02",
      memo: "one more",
      lines: [
        { account: "bank", side: "debit", amountMinor: 1n },
        { account: "capital", side: "credit", amountMinor: 1n },
      ],
    });
    expect(l.balance("bank")).toBe(MAX_AMOUNT_MINOR + 1n);
    expect(trialBalance(l, { asOf: "2026-12-31" }).balanced).toBe(true);
    expectCode(
      () =>
        l.post({
          id: "over",
          date: "2026-03-03",
          memo: "too big",
          lines: [
            { account: "bank", side: "debit", amountMinor: MAX_AMOUNT_MINOR + 1n },
            { account: "capital", side: "credit", amountMinor: MAX_AMOUNT_MINOR + 1n },
          ],
        }),
      "INVALID_INPUT",
    );
  });
});

describe("property: the books always tie out", () => {
  it("the trial balance sums to zero (debits equal credits) at every date", () => {
    fc.assert(
      fc.property(planned, date, (plan, asOf) => {
        const l = build(plan);
        for (const at of [asOf, "2026-06-30", "2026-12-31"]) {
          const tb = trialBalance(l, { asOf: at, includeZero: true });
          expect(tb.balanced).toBe(true);
          const debit = tb.rows.reduce((s, r) => s + r.debitMinor, 0n);
          const credit = tb.rows.reduce((s, r) => s + r.creditMinor, 0n);
          expect(debit).toBe(credit);
          // And it agrees with a sum taken straight from the entries.
          const net = [...netOf(l, at).values()].reduce((s, n) => s + n, 0n);
          expect(net).toBe(0n);
        }
      }),
      RUNS,
    );
  });

  it("assets equal liabilities plus equity plus current earnings", () => {
    fc.assert(
      fc.property(planned, date, (plan, asOf) => {
        const l = build(plan);
        const bs = balanceSheet(l, { asOf });
        expect(bs.balanced).toBe(true);
        for (const c of bs.currencies) {
          expect(c.totalAssetsMinor).toBe(c.totalLiabilitiesMinor + c.totalEquityMinor);
          expect(c.differenceMinor).toBe(0n);
        }
      }),
      RUNS,
    );
  });

  it("balances use exact bigint arithmetic: they equal the sum of the posted lines", () => {
    fc.assert(
      fc.property(planned, (plan) => {
        const l = build(plan);
        const net = netOf(l);
        for (const a of l.accounts()) {
          if (l.isHeader(a.id)) continue;
          const own = net.get(a.id) ?? 0n;
          const debitNormal = a.type === "asset" || a.type === "expense";
          expect(l.balance(a.id)).toBe(debitNormal ? own : -own);
        }
        // Headers roll up their children exactly.
        expect(l.balance("revenue")).toBe(l.balance("consulting") + l.balance("products"));
        expect(l.balance("opex")).toBe(
          l.balance("rent") + l.balance("software") + l.balance("office"),
        );
      }),
      RUNS,
    );
  });

  it("an account ledger's running balance ends at the account balance", () => {
    fc.assert(
      fc.property(planned, account, (plan, id) => {
        const l = build(plan);
        const full = accountLedger(l, id);
        expect(full.closingMinor).toBe(l.balance(id));
        let running = full.openingMinor;
        const sign =
          l.account(id)?.type === "asset" || l.account(id)?.type === "expense" ? 1n : -1n;
        for (const r of full.rows) {
          running += (r.debitMinor - r.creditMinor) * sign;
          expect(r.balanceMinor).toBe(running);
        }
        expect(running).toBe(full.closingMinor);
        // Dates never go backwards.
        const dates = full.rows.map((r) => r.date);
        expect(dates).toEqual([...dates].sort());
      }),
      RUNS,
    );
  });

  it("opening plus movement equals closing for any window", () => {
    fc.assert(
      fc.property(planned, account, date, date, (plan, id, a, b) => {
        const [from, to] = a <= b ? [a, b] : [b, a];
        const l = build(plan);
        const w = accountLedger(l, id, { from, to });
        const sign =
          l.account(id)?.type === "asset" || l.account(id)?.type === "expense" ? 1n : -1n;
        expect(w.openingMinor + (w.totalDebitMinor - w.totalCreditMinor) * sign).toBe(
          w.closingMinor,
        );
        expect(w.closingMinor).toBe(l.balance(id, { asOf: to }));
        for (const r of w.rows) expect(r.date >= from && r.date <= to).toBe(true);
      }),
      RUNS,
    );
  });
});

describe("property: corrections are reversals", () => {
  it("posting then reversing an entry leaves every balance where it was", () => {
    fc.assert(
      fc.property(planned, balancedLines, date, (plan, lines, d) => {
        const l = build(plan);
        const before = allBalances(l);
        l.post({ id: "extra", date: d, memo: "to be reversed", lines });
        l.reverse("extra", "2026-12-31");
        expect(allBalances(l)).toEqual(before);
        expect(trialBalance(l, { asOf: "2026-12-31" }).balanced).toBe(true);
      }),
      RUNS,
    );
  });

  it("reversing any entry equals never having posted it, and the original is untouched", () => {
    fc.assert(
      fc.property(planned, fc.nat(), (plan, pick) => {
        const i = pick % plan.length;
        const l = build(plan);
        const original = l.entry(`e${i}`);
        const frozen = JSON.stringify(original, (_k, v) => (typeof v === "bigint" ? `${v}n` : v));
        const reversal = l.reverse(`e${i}`, "2026-12-31").entry;
        const without = build(plan, { skip: i });
        expect(allBalances(l)).toEqual(allBalances(without));
        // The original is the same object with the same content; nothing was edited.
        expect(l.entry(`e${i}`)).toBe(original);
        expect(
          JSON.stringify(l.entry(`e${i}`), (_k, v) => (typeof v === "bigint" ? `${v}n` : v)),
        ).toBe(frozen);
        // Its mirror, line for line.
        expect(reversal.reversesId).toBe(`e${i}`);
        expect(reversal.lines.map((x) => [x.account, x.amountMinor])).toEqual(
          (original?.lines ?? []).map((x) => [x.account, x.amountMinor]),
        );
        // A second correction of the same entry is refused.
        expectCode(() => l.reverse(`e${i}`, "2026-12-31", { id: "again" }), "ALREADY_REVERSED");
        expect(l.verify().ok).toBe(true);
      }),
      RUNS,
    );
  });

  it("entries are frozen: no property of a posted entry or its lines can be assigned", () => {
    fc.assert(
      fc.property(planned, (plan) => {
        const l = build(plan);
        for (const e of l.entries()) {
          expect(Object.isFrozen(e)).toBe(true);
          expect(Object.isFrozen(e.lines)).toBe(true);
          for (const x of e.lines) expect(Object.isFrozen(x)).toBe(true);
          expect(() => {
            (e as { memo: string }).memo = "changed";
          }).toThrow(TypeError);
          expect(() => {
            (e.lines[0] as { amountMinor: bigint }).amountMinor = 1n;
          }).toThrow(TypeError);
        }
      }),
      { ...RUNS, numRuns: 30 },
    );
  });
});

describe("property: closed periods are locked", () => {
  const attempts = fc.array(fc.record({ date, lines: balancedLines }), { maxLength: 8 });

  it("nothing can be posted into a closed month or any month before it", () => {
    fc.assert(
      fc.property(planned, fc.integer({ min: 1, max: 11 }), attempts, (plan, lockMonth, tries) => {
        const l = build(plan);
        for (let m = 1; m <= lockMonth; m++) l.closePeriod(`2026-${pad(m)}`);
        const frontier = `2026-${pad(lockMonth)}`;
        expect(l.lockedThrough()).toBe(frontier);
        tries.forEach((t, k) => {
          const id = `late${k}`;
          if (t.date.slice(0, 7) <= frontier) {
            const head = l.headHash();
            expectCode(
              () => l.post({ id, date: t.date, memo: "back-dated", lines: t.lines }),
              "PERIOD_LOCKED",
            );
            expect(l.headHash()).toBe(head);
            expect(l.entry(id)).toBeUndefined();
          } else {
            expect(l.post({ id, date: t.date, memo: "current", lines: t.lines }).replayed).toBe(
              false,
            );
          }
        });
        expect(l.verify().ok).toBe(true);
      }),
      RUNS,
    );
  });

  it("a locked month cannot be corrected by dating the reversal inside it, only after it", () => {
    fc.assert(
      fc.property(planned, (plan) => {
        const l = build(plan);
        for (let m = 1; m <= 12; m++) {
          if (m < 12) l.closePeriod(`2026-${pad(m)}`);
        }
        // Only December is open. Take an entry from any locked month.
        const locked = l.entries().find((e) => e.date < "2026-12-01");
        if (!locked) return;
        expectCode(() => l.reverse(locked.id, locked.date), "PERIOD_LOCKED");
        const rev = l.reverse(locked.id, "2026-12-15");
        expect(rev.entry.date).toBe("2026-12-15");
        expect(l.entry(locked.id)).toBe(locked);
        expect(l.verify().ok).toBe(true);
      }),
      { ...RUNS, numRuns: 60 },
    );
  });

  it("a reopened month is recorded forever, and posting works again only until it is closed again", () => {
    const l = chartLedger();
    l.post({
      id: "a",
      date: "2026-03-10",
      memo: "march",
      lines: [
        { account: "bank", side: "debit", amountMinor: 5n },
        { account: "capital", side: "credit", amountMinor: 5n },
      ],
    });
    l.closePeriod("2026-03");
    l.reopen("2026-03", { reason: "missed an invoice", by: "finance" });
    l.post({
      id: "b",
      date: "2026-03-20",
      memo: "late invoice",
      lines: [
        { account: "rent", side: "debit", amountMinor: 3n },
        { account: "bank", side: "credit", amountMinor: 3n },
      ],
    });
    l.closePeriod("2026-03");
    expect(l.periodEvents().map((e) => e.action)).toEqual(["close", "reopen", "close"]);
    expectCode(
      () =>
        l.post({
          id: "c",
          date: "2026-03-21",
          memo: "x",
          lines: [
            { account: "rent", side: "debit", amountMinor: 1n },
            { account: "bank", side: "credit", amountMinor: 1n },
          ],
        }),
      "PERIOD_LOCKED",
    );
  });
});

describe("property: idempotency keys", () => {
  it("a retry with the same key and content returns the original and changes nothing", () => {
    fc.assert(
      fc.property(balancedLines, date, fc.integer({ min: 2, max: 5 }), (lines, d, times) => {
        const l = chartLedger();
        const first = l.post(
          { id: "e1", date: d, memo: "once", lines },
          { idempotencyKey: "key-1" },
        );
        const head = l.headHash();
        for (let i = 1; i < times; i++) {
          const again = l.post(
            { id: "e1", date: d, memo: "once", lines },
            { idempotencyKey: "key-1" },
          );
          expect(again.replayed).toBe(true);
          expect(again.entry).toBe(first.entry);
        }
        expect(first.replayed).toBe(false);
        expect(l.entries()).toHaveLength(1);
        expect(l.headHash()).toBe(head);
      }),
      RUNS,
    );
  });

  it("the same key with different content is refused, whatever id the retry carries", () => {
    fc.assert(
      fc.property(balancedLines, date, (lines, d) => {
        const l = chartLedger();
        l.post({ id: "e1", date: d, memo: "once", lines }, { idempotencyKey: "key-1" });
        const head = l.headHash();
        for (const id of ["e1", "e2"]) {
          expectCode(
            () =>
              l.post({ id, date: d, memo: "different memo", lines }, { idempotencyKey: "key-1" }),
            "IDEMPOTENCY_CONFLICT",
          );
        }
        expect(l.headHash()).toBe(head);
        expect(l.entries()).toHaveLength(1);
      }),
      RUNS,
    );
  });

  it("the same content under the same key is one posting, even if the retry invents a new id", () => {
    fc.assert(
      fc.property(balancedLines, date, (lines, d) => {
        const l = chartLedger();
        const first = l.post(
          { id: "e1", date: d, memo: "once", lines },
          { idempotencyKey: "key-1" },
        );
        const retry = l.post(
          { id: "e2", date: d, memo: "once", lines },
          { idempotencyKey: "key-1" },
        );
        expect(retry.replayed).toBe(true);
        expect(retry.entry).toBe(first.entry);
        expect(l.entry("e2")).toBeUndefined();
        expect(l.entries()).toHaveLength(1);
      }),
      RUNS,
    );
  });
});

describe("property: the snapshot is tamper evident", () => {
  it("export then import gives the same books, the same head hash and the same text", () => {
    fc.assert(
      fc.property(planned, (plan) => {
        const l = build(plan);
        const text = l.exportSnapshot();
        const back = Ledger.fromSnapshot(text, { expectedHeadHash: l.headHash() });
        expect(back.headHash()).toBe(l.headHash());
        expect(back.exportSnapshot()).toBe(text);
        expect(allBalances(back)).toEqual(allBalances(l));
        expect(back.verify().ok).toBe(true);
      }),
      { ...RUNS, numRuns: 60 },
    );
  });

  it("changing any single digit anywhere in the file is detected", () => {
    fc.assert(
      fc.property(planned, fc.nat(), fc.integer({ min: 1, max: 9 }), (plan, pick, bump) => {
        const text = build(plan).exportSnapshot();
        const digits: number[] = [];
        for (let i = 0; i < text.length; i++) if (/[0-9]/.test(text[i] ?? "")) digits.push(i);
        const at = digits[pick % digits.length] ?? 0;
        const was = Number(text[at]);
        const changed = `${text.slice(0, at)}${(was + bump) % 10}${text.slice(at + 1)}`;
        expect(() => Ledger.fromSnapshot(changed)).toThrow(LedgerError);
      }),
      { ...RUNS, numRuns: 150 },
    );
  });

  it("dropping, duplicating or swapping records is detected, even with the record count fixed up", () => {
    fc.assert(
      fc.property(
        planned,
        fc.nat(),
        fc.constantFrom("drop", "duplicate", "swap"),
        (plan, pick, how) => {
          const snap = JSON.parse(build(plan).exportSnapshot()) as {
            records: unknown[];
            recordCount: number;
          };
          const n = snap.records.length;
          const i = pick % n;
          if (how === "drop") snap.records.splice(i, 1);
          else if (how === "duplicate") snap.records.splice(i, 0, snap.records[i]);
          else {
            const j = (i + 1) % n;
            [snap.records[i], snap.records[j]] = [snap.records[j], snap.records[i]];
          }
          snap.recordCount = snap.records.length;
          expect(() => Ledger.fromSnapshot(JSON.stringify(snap))).toThrow(LedgerError);
        },
      ),
      { ...RUNS, numRuns: 60 },
    );
  });
});

describe("property: determinism", () => {
  it("the same operations on the same clock give byte-identical logs and reports", () => {
    fc.assert(
      fc.property(planned, (plan) => {
        const run = (): { text: string; tb: string } => {
          const l = chartLedger();
          plan.forEach((e, i) =>
            l.post({ id: `e${i}`, date: e.date, memo: `entry ${i}`, lines: e.lines }),
          );
          const tb = trialBalance(l, { asOf: "2026-12-31" });
          return {
            text: l.exportSnapshot(),
            tb: JSON.stringify(tb, (_k, v) => (typeof v === "bigint" ? `${v}n` : v)),
          };
        };
        expect(run()).toEqual(run());
      }),
      { ...RUNS, numRuns: 40 },
    );
  });

  it("uses the injected clock for postedAt and nothing else", () => {
    const l = new Ledger({ clock: fakeClock("2030-01-01T00:00:00.000Z") });
    l.addAccount({ id: "a", code: "1", name: "A", type: "asset", currency: "USD" });
    l.addAccount({ id: "b", code: "2", name: "B", type: "equity", currency: "USD" });
    const e = l.post({
      id: "e1",
      date: "2026-01-05",
      memo: "dated by the books, stamped by the clock",
      lines: [
        { account: "a", side: "debit", amountMinor: 1n },
        { account: "b", side: "credit", amountMinor: 1n },
      ],
    }).entry;
    expect(e.date).toBe("2026-01-05");
    expect(e.postedAt.startsWith("2030-01-01T00:00:")).toBe(true);
  });
});

describe("property: foreign exchange goes through clearing accounts", () => {
  const fxLedger = (): Ledger => {
    const l = new Ledger({ clock: fakeClock() });
    const acct = (
      id: string,
      code: string,
      type: "asset" | "equity",
      currency: string,
      role?: "fx-clearing",
    ) => l.addAccount({ id, code, name: id, type, currency, ...(role ? { role } : {}) });
    acct("bank-usd", "1000", "asset", "USD");
    acct("bank-eur", "1010", "asset", "EUR");
    acct("fx-usd", "1900", "equity", "USD", "fx-clearing");
    acct("fx-eur", "1910", "equity", "EUR", "fx-clearing");
    acct("cap-usd", "3000", "equity", "USD");
    acct("cap-eur", "3010", "equity", "EUR");
    return l;
  };
  const convert = (id: string, usd: bigint, eur: bigint, toEur: boolean): NewEntry => ({
    id,
    date: "2026-05-02",
    memo: "convert",
    lines: toEur
      ? [
          { account: "bank-eur", side: "debit", amountMinor: eur },
          { account: "fx-eur", side: "credit", amountMinor: eur },
          { account: "fx-usd", side: "debit", amountMinor: usd },
          { account: "bank-usd", side: "credit", amountMinor: usd },
        ]
      : [
          { account: "bank-usd", side: "debit", amountMinor: usd },
          { account: "fx-usd", side: "credit", amountMinor: usd },
          { account: "fx-eur", side: "debit", amountMinor: eur },
          { account: "bank-eur", side: "credit", amountMinor: eur },
        ],
  });

  it("each currency balances on its own however the conversions go", () => {
    const conv = fc.array(
      fc.tuple(
        fc.bigInt({ min: 1n, max: 10n ** 12n }),
        fc.bigInt({ min: 1n, max: 10n ** 12n }),
        fc.boolean(),
      ),
      { minLength: 1, maxLength: 15 },
    );
    fc.assert(
      fc.property(conv, (list) => {
        const l = fxLedger();
        l.post({
          id: "cap-usd",
          date: "2026-05-01",
          memo: "fund usd",
          lines: [
            { account: "bank-usd", side: "debit", amountMinor: 10n ** 13n },
            { account: "cap-usd", side: "credit", amountMinor: 10n ** 13n },
          ],
        });
        l.post({
          id: "cap-eur",
          date: "2026-05-01",
          memo: "fund eur",
          lines: [
            { account: "bank-eur", side: "debit", amountMinor: 10n ** 13n },
            { account: "cap-eur", side: "credit", amountMinor: 10n ** 13n },
          ],
        });
        list.forEach(([usd, eur, toEur], i) => l.post(convert(`fx${i}`, usd, eur, toEur)));
        const tb = trialBalance(l, { asOf: "2026-12-31" });
        expect(tb.balanced).toBe(true);
        expect(tb.totals.map((t) => t.currency)).toEqual(["EUR", "USD"]);
        for (const t of tb.totals) expect(t.debitMinor).toBe(t.creditMinor);
        expect(balanceSheet(l, { asOf: "2026-12-31" }).balanced).toBe(true);
        expect(l.verify().ok).toBe(true);
      }),
      RUNS,
    );
  });

  it("a conversion that skips either clearing account is refused", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 10n ** 12n }),
        fc.bigInt({ min: 1n, max: 10n ** 12n }),
        fc.constantFrom("fx-usd", "fx-eur"),
        (usd, eur, skip) => {
          const l = fxLedger();
          const e = convert("x", usd, eur, true);
          const lines = e.lines.map((x) =>
            x.account === skip
              ? { ...x, account: x.side === "debit" ? "bank-usd" : "bank-eur" }
              : x,
          );
          // Moving a clearing leg onto a bank account keeps each currency balanced but skips the
          // clearing account, which the engine must refuse.
          const head = l.headHash();
          expect(() => l.post({ ...e, lines })).toThrow(LedgerError);
          expect(l.headHash()).toBe(head);
        },
      ),
      { ...RUNS, numRuns: 40 },
    );
  });

  it("an entry mixing currencies without conversion legs does not balance and is refused", () => {
    const l = fxLedger();
    const head = l.headHash();
    expectCode(
      () =>
        l.post({
          id: "mix",
          date: "2026-05-02",
          memo: "usd debit against eur credit",
          lines: [
            { account: "bank-usd", side: "debit", amountMinor: 100n },
            { account: "bank-eur", side: "credit", amountMinor: 100n },
          ],
        }),
      "UNBALANCED",
    );
    expect(l.headHash()).toBe(head);
  });
});
