import { describe, expect, it } from "vitest";
import {
  Ledger,
  type LedgerRecord,
  MemoryLedgerStore,
  type NewEntry,
  compareCodes,
  smallBusinessChart,
} from "../src/index";
import { chartLedger, expectCode, fakeClock, simpleEntry } from "./helpers";

describe("chart of accounts", () => {
  it("sorts codes naturally and keeps the chart sorted", () => {
    expect(["10", "2", "1.5", "1", "A", "a", "2a", "2"].sort(compareCodes)).toEqual([
      "1",
      "1.5",
      "2",
      "2",
      "2a",
      "10",
      "A",
      "a",
    ]);
    const l = new Ledger({ clock: fakeClock() });
    for (const [id, code] of [
      ["x10", "10"],
      ["x2", "2"],
      ["x1", "1"],
    ] as const) {
      l.addAccount({ id, code, name: id, type: "asset", currency: "USD" });
    }
    expect(l.accounts().map((a) => a.code)).toEqual(["1", "2", "10"]);
  });

  it("rejects duplicate ids and codes", () => {
    const l = chartLedger();
    expectCode(
      () => l.addAccount({ id: "bank", code: "9999", name: "x", type: "asset", currency: "USD" }),
      "DUPLICATE_ACCOUNT",
    );
    expectCode(
      () => l.addAccount({ id: "other", code: "1000", name: "x", type: "asset", currency: "USD" }),
      "DUPLICATE_ACCOUNT",
    );
  });

  it("enforces parent rules: exists, same type, same currency", () => {
    const l = chartLedger();
    l.registerCurrency("EUR", 2);
    expectCode(
      () =>
        l.addAccount({
          id: "a1",
          code: "7001",
          name: "x",
          type: "expense",
          currency: "USD",
          parent: "nope",
        }),
      "CHART_RULE",
    );
    expectCode(
      () =>
        l.addAccount({
          id: "a2",
          code: "7002",
          name: "x",
          type: "asset",
          currency: "USD",
          parent: "opex",
        }),
      "CHART_RULE",
    );
    expectCode(
      () =>
        l.addAccount({
          id: "a3",
          code: "7003",
          name: "x",
          type: "expense",
          currency: "EUR",
          parent: "opex",
        }),
      "CHART_RULE",
    );
  });

  it("makes parents header accounts that cannot be posted to", () => {
    const l = chartLedger();
    expect(l.isHeader("opex")).toBe(true);
    expect(l.isHeader("rent")).toBe(false);
    expect(l.childrenOf("opex").map((a) => a.id)).toEqual(["rent", "software", "office"]);
    expectCode(() => l.post(simpleEntry("e1", "2026-10-01", "opex", "bank", 100n)), "NOT_POSTABLE");
  });

  it("refuses to turn an account with postings into a header", () => {
    const l = chartLedger();
    l.post(simpleEntry("e1", "2026-10-01", "rent", "bank", 100n));
    expectCode(
      () =>
        l.addAccount({
          id: "rent-sub",
          code: "5101",
          name: "Sub",
          type: "expense",
          currency: "USD",
          parent: "rent",
        }),
      "CHART_RULE",
    );
  });

  it("registers common currencies itself, others only on request", () => {
    const l = new Ledger({ clock: fakeClock() });
    expectCode(
      () => l.addAccount({ id: "x", code: "1", name: "x", type: "asset", currency: "XTS" }),
      "UNKNOWN_CURRENCY",
    );
    expect(l.records()).toHaveLength(0);
    l.addAccount({ id: "usd", code: "1", name: "USD", type: "asset", currency: "USD" });
    expect(l.currencyScale("USD")).toBe(2);
    l.registerCurrency("XTS", 4);
    l.registerCurrency("XTS", 4); // same pair again is a no-op
    expect(l.currencyScale("XTS")).toBe(4);
    expectCode(() => l.registerCurrency("XTS", 3), "CURRENCY_CONFLICT");
    expectCode(() => l.currencyScale("ZZZ"), "UNKNOWN_CURRENCY");
    expectCode(() => l.registerCurrency("bad code", 2), "INVALID_INPUT");
  });

  it("leaves no trace when an account is refused", () => {
    const l = new Ledger({ clock: fakeClock() });
    expectCode(
      () =>
        l.addAccount({
          id: "orphan",
          code: "1",
          name: "x",
          type: "asset",
          currency: "USD",
          parent: "missing",
        }),
      "CHART_RULE",
    );
    expect(l.records()).toHaveLength(0);
    expect(l.currencies().size).toBe(0);
  });

  it("validates account fields", () => {
    const l = new Ledger({ clock: fakeClock() });
    const base = { id: "a", code: "1", name: "A", type: "asset", currency: "USD" } as const;
    expectCode(() => l.addAccount({ ...base, type: "revenue" } as never), "INVALID_INPUT");
    expectCode(() => l.addAccount({ ...base, name: "" }), "INVALID_INPUT");
    expectCode(() => l.addAccount({ ...base, name: "two\nlines" }), "INVALID_INPUT");
    expectCode(() => l.addAccount({ ...base, code: "has space" }), "INVALID_INPUT");
    expectCode(() => l.addAccount({ ...base, id: "bad id" }), "INVALID_INPUT");
    expectCode(() => l.addAccount({ ...base, currency: "usd" }), "INVALID_INPUT");
    expectCode(() => l.addAccount({ ...base, extra: 1 } as never), "INVALID_INPUT");
  });

  it("designates one fx-clearing account per currency, on the balance sheet only", () => {
    const l = new Ledger({ clock: fakeClock() });
    l.addAccount({
      id: "fx-usd",
      code: "1900",
      name: "FX clearing USD",
      type: "equity",
      currency: "USD",
      role: "fx-clearing",
    });
    expect(l.fxClearingAccount("USD")?.id).toBe("fx-usd");
    expectCode(
      () =>
        l.addAccount({
          id: "fx-usd-2",
          code: "1901",
          name: "second",
          type: "equity",
          currency: "USD",
          role: "fx-clearing",
        }),
      "CHART_RULE",
    );
    expectCode(
      () =>
        l.addAccount({
          id: "fx-pl",
          code: "1902",
          name: "pl",
          type: "expense",
          currency: "EUR",
          role: "fx-clearing",
        }),
      "CHART_RULE",
    );
    expectCode(
      () =>
        l.addAccount({
          id: "fx-child",
          code: "1903",
          name: "child",
          type: "equity",
          currency: "USD",
          parent: "fx-usd",
        }),
      "CHART_RULE",
    );
  });

  it("deactivates and reactivates accounts", () => {
    const l = chartLedger();
    expect(l.setAccountActive("rent", false).active).toBe(false);
    expectCode(
      () => l.post(simpleEntry("e1", "2026-10-01", "rent", "bank", 100n)),
      "INACTIVE_ACCOUNT",
    );
    const n = l.records().length;
    expect(l.setAccountActive("rent", false).active).toBe(false); // no change, no record
    expect(l.records()).toHaveLength(n);
    expect(l.setAccountActive("rent", true).active).toBe(true);
    l.post(simpleEntry("e1", "2026-10-01", "rent", "bank", 100n));
    expectCode(() => l.setAccountActive("ghost", true), "UNKNOWN_ACCOUNT");
  });
});

describe("posting", () => {
  it("posts a balanced entry and returns a sealed, frozen record", () => {
    const l = chartLedger();
    const { entry, replayed } = l.post({
      ...simpleEntry("e1", "2026-10-01", "bank", "capital", 123456n),
      meta: { source: "test", n: 3, ok: true, none: null },
    });
    expect(replayed).toBe(false);
    expect(entry.id).toBe("e1");
    expect(entry.lines).toEqual([
      { account: "bank", side: "debit", amountMinor: 123456n },
      { account: "capital", side: "credit", amountMinor: 123456n },
    ]);
    expect(entry.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(entry.postedAt).toMatch(/^2026-11-29T10:00:\d\d\.000Z$/);
    expect(entry.seq).toBeGreaterThan(1);
    expect(l.entry("e1")).toBe(entry);
    expect(l.entries()).toEqual([entry]);
    expect(l.balance("bank")).toBe(123456n);
    expect(l.balance("capital")).toBe(123456n);
  });

  it("assigns a growing sequence and a chain of hashes", () => {
    const l = chartLedger();
    const a = l.post(simpleEntry("e1", "2026-10-01", "bank", "capital", 1n)).entry;
    const b = l.post(simpleEntry("e2", "2026-10-02", "bank", "capital", 2n)).entry;
    expect(b.seq).toBe(a.seq + 1);
    expect(b.hash).not.toBe(a.hash);
    const recs = l.records();
    expect(recs[recs.length - 1]?.prevHash).toBe(a.hash);
    expect(l.headHash()).toBe(b.hash);
    expect(l.verify()).toMatchObject({ ok: true, problems: [] });
  });

  it("rejects an unbalanced entry and says by how much, per currency", () => {
    const l = chartLedger();
    const e = expectCode(
      () =>
        l.post({
          id: "e1",
          date: "2026-10-01",
          memo: "bad",
          lines: [
            { account: "bank", side: "debit", amountMinor: 10000n },
            { account: "capital", side: "credit", amountMinor: 9000n },
          ],
        }),
      "UNBALANCED",
    );
    expect(e.message).toContain("USD");
    expect(e.message).toContain("100.00");
    expect(e.message).toContain("90.00");
    expect(l.entries()).toHaveLength(0);
  });

  it("rejects entries that are all on one side", () => {
    const l = chartLedger();
    expectCode(
      () =>
        l.post({
          id: "e1",
          date: "2026-10-01",
          memo: "bad",
          lines: [
            { account: "bank", side: "debit", amountMinor: 5n },
            { account: "capital", side: "debit", amountMinor: 5n },
          ],
        }),
      "UNBALANCED",
    );
  });

  it("rejects malformed entries", () => {
    const l = chartLedger();
    const ok = simpleEntry("e1", "2026-10-01", "bank", "capital", 100n);
    const bad = (patch: Record<string, unknown>) => () => l.post({ ...ok, ...patch } as NewEntry);
    expectCode(bad({ lines: [ok.lines[0]] }), "INVALID_INPUT"); // one line
    expectCode(bad({ lines: [] }), "INVALID_INPUT");
    expectCode(bad({ date: "2026-02-30" }), "INVALID_INPUT");
    expectCode(bad({ date: "2026-10-01T00:00:00Z" }), "INVALID_INPUT");
    expectCode(bad({ memo: "" }), "INVALID_INPUT");
    expectCode(bad({ memo: "line one\nline two" }), "INVALID_INPUT");
    expectCode(bad({ memo: "‮evil" }), "INVALID_INPUT");
    expectCode(bad({ memo: "x".repeat(501) }), "INVALID_INPUT");
    expectCode(bad({ id: "has space" }), "INVALID_INPUT");
    expectCode(bad({ id: "x".repeat(101) }), "INVALID_INPUT");
    expectCode(bad({ extra: true }), "INVALID_INPUT");
    expectCode(bad({ meta: { f: 1.5 } }), "INVALID_INPUT");
    expectCode(bad({ meta: { nested: { a: 1 } } }), "INVALID_INPUT");
    expectCode(bad({ meta: { "bad key": 1 } }), "INVALID_INPUT");
    expect(l.entries()).toHaveLength(0);
  });

  it("rejects zero, negative, non-bigint and oversized line amounts", () => {
    const l = chartLedger();
    const line = (amountMinor: unknown) => ({
      id: "e1",
      date: "2026-10-01",
      memo: "m",
      lines: [
        { account: "bank", side: "debit", amountMinor },
        { account: "capital", side: "credit", amountMinor },
      ],
    });
    for (const amt of [0n, -5n, 5, "5", 1.5, null, 10n ** 38n + 1n]) {
      expectCode(() => l.post(line(amt) as never), "INVALID_INPUT");
    }
    l.post(line(10n ** 38n) as never); // the cap itself is fine
  });

  it("rejects unknown accounts and a thousand-and-one lines", () => {
    const l = chartLedger();
    expectCode(
      () => l.post(simpleEntry("e1", "2026-10-01", "ghost", "capital", 5n)),
      "UNKNOWN_ACCOUNT",
    );
    const lines = Array.from({ length: 1001 }, (_, i) => ({
      account: "bank",
      side: i % 2 ? ("credit" as const) : ("debit" as const),
      amountMinor: 1n,
    }));
    expectCode(() => l.post({ id: "e1", date: "2026-10-01", memo: "m", lines }), "INVALID_INPUT");
  });

  it("does not echo free text in error messages", () => {
    const l = chartLedger();
    const secret = "sk-live-0123456789abcdef";
    try {
      l.post({ ...simpleEntry("e1", "2026-10-01", "bank", "capital", 5n), memo: `${secret}\n` });
    } catch (e) {
      expect(String((e as Error).message)).not.toContain(secret);
    }
  });
});

describe("postJson (untrusted tool input)", () => {
  it("reads decimal amounts at the account currency scale", () => {
    const l = chartLedger();
    const { entry } = l.postJson({
      id: "j1",
      date: "2026-10-01",
      memo: "decimal",
      lines: [
        { account: "bank", side: "debit", amount: "12.34" },
        { account: "capital", side: "credit", amountMinor: "1234" },
      ],
    });
    expect(entry.lines.map((x) => x.amountMinor)).toEqual([1234n, 1234n]);
  });

  it("rejects excess precision, signs, both or neither amount, unknown keys", () => {
    const l = chartLedger();
    const mk =
      (lines: unknown[], extra: Record<string, unknown> = {}) =>
      () =>
        l.postJson({ id: "j1", date: "2026-10-01", memo: "m", lines, ...extra });
    const d = (amount: string) => [
      { account: "bank", side: "debit", amount },
      { account: "capital", side: "credit", amount },
    ];
    expectCode(mk(d("12.345")), "INVALID_INPUT");
    expectCode(mk(d("-1.00")), "INVALID_INPUT");
    expectCode(mk(d("0.00")), "INVALID_INPUT");
    expectCode(mk(d("1e2")), "INVALID_INPUT");
    expectCode(
      mk([
        { account: "bank", side: "debit", amount: "1.00", amountMinor: "100" },
        { account: "capital", side: "credit", amount: "1.00" },
      ]),
      "INVALID_INPUT",
    );
    expectCode(
      mk([
        { account: "bank", side: "debit" },
        { account: "capital", side: "credit", amount: "1.00" },
      ]),
      "INVALID_INPUT",
    );
    expectCode(mk(d("1.00"), { surprise: 1 }), "INVALID_INPUT");
    expectCode(
      mk([
        { account: "ghost", side: "debit", amount: "1.00" },
        { account: "capital", side: "credit", amount: "1.00" },
      ]),
      "UNKNOWN_ACCOUNT",
    );
    expectCode(() => l.postJson("not an object"), "INVALID_INPUT");
    expectCode(() => l.postJson(null), "INVALID_INPUT");
    expect(l.entries()).toHaveLength(0);
  });

  it("uses the scale of each account's currency", () => {
    const l = new Ledger({ clock: fakeClock() });
    l.addAccount({ id: "yen", code: "1", name: "Yen", type: "asset", currency: "JPY" });
    l.addAccount({ id: "cap", code: "2", name: "Cap", type: "equity", currency: "JPY" });
    const { entry } = l.postJson({
      id: "j1",
      date: "2026-10-01",
      memo: "m",
      lines: [
        { account: "yen", side: "debit", amount: "1500" },
        { account: "cap", side: "credit", amount: "1500" },
      ],
    });
    expect(entry.lines[0]?.amountMinor).toBe(1500n);
    expectCode(
      () =>
        l.postJson({
          id: "j2",
          date: "2026-10-01",
          memo: "m",
          lines: [
            { account: "yen", side: "debit", amount: "15.50" },
            { account: "cap", side: "credit", amount: "15.50" },
          ],
        }),
      "INVALID_INPUT",
    );
  });
});

describe("immutability", () => {
  it("returns deeply frozen entries that cannot be changed", () => {
    const l = chartLedger();
    const { entry } = l.post({
      ...simpleEntry("e1", "2026-10-01", "bank", "capital", 500n),
      meta: { a: "b" },
    });
    expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.isFrozen(entry.lines)).toBe(true);
    expect(Object.isFrozen(entry.lines[0])).toBe(true);
    expect(Object.isFrozen(entry.meta)).toBe(true);
    expect(() => {
      (entry as { memo: string }).memo = "changed";
    }).toThrow(TypeError);
    expect(() => {
      (entry.lines[0] as { amountMinor: bigint }).amountMinor = 1n;
    }).toThrow(TypeError);
    expect(() => {
      (entry.lines as unknown[]).push({});
    }).toThrow(TypeError);
    expect(() => {
      (entry.meta as Record<string, unknown>).a = "c";
    }).toThrow(TypeError);
    expect(l.entry("e1")?.memo).toBe("entry e1");
    expect(l.balance("bank")).toBe(500n);
  });

  it("does not alias the caller's input", () => {
    const l = chartLedger();
    const input = simpleEntry("e1", "2026-10-01", "bank", "capital", 500n);
    l.post(input);
    input.lines[0]!.amountMinor = 999999n;
    input.memo = "tampered after the fact";
    expect(l.entry("e1")?.lines[0]?.amountMinor).toBe(500n);
    expect(l.entry("e1")?.memo).toBe("entry e1");
    expect(l.verify().ok).toBe(true);
  });

  it("hands out copies of its lists", () => {
    const l = chartLedger();
    l.post(simpleEntry("e1", "2026-10-01", "bank", "capital", 5n));
    (l.entries() as unknown[]).length = 0;
    (l.records() as unknown[]).length = 0;
    expect(l.entries()).toHaveLength(1);
    expect(l.records().length).toBeGreaterThan(1);
    expect(l.verify().ok).toBe(true);
  });

  it("exposes no way to edit, delete or overwrite a posted entry", () => {
    // If this list changes, a new public method was added: check it cannot touch posted entries.
    expect(Object.getOwnPropertyNames(Ledger.prototype).sort()).toEqual(
      [
        "constructor",
        "account",
        "accounts",
        "addAccount",
        "balance",
        "childrenOf",
        "closePeriod",
        "currencies",
        "currencyScale",
        "entries",
        "entry",
        "exportSnapshot",
        "fxClearingAccount",
        "headHash",
        "isHeader",
        "isLocked",
        "lockedThrough",
        "periodEvents",
        "post",
        "postJson",
        "records",
        "registerCurrency",
        "reopen",
        "reversalOf",
        "reverse",
        "setAccountActive",
        "verify",
      ].sort(),
    );
    expect(Object.getOwnPropertyNames(MemoryLedgerStore.prototype).sort()).toEqual(
      ["constructor", "all", "append", "last", "size"].sort(),
    );
  });

  it("refuses a store write that would rewrite history", () => {
    const l = chartLedger();
    l.post(simpleEntry("e1", "2026-10-01", "bank", "capital", 5n));
    const store = new MemoryLedgerStore(l.records());
    const first = l.records()[0] as LedgerRecord;
    expectCode(() => store.append(first), "CORRUPT"); // replaying an old record
    expectCode(() => store.append({ ...first, seq: store.size() + 1 }), "CORRUPT"); // wrong link
  });
});

describe("idempotency", () => {
  const entry = simpleEntry("e1", "2026-10-01", "bank", "capital", 700n);

  it("returns the original for a retry with the same key and content", () => {
    const l = chartLedger();
    const first = l.post(entry, { idempotencyKey: "req-1" });
    const again = l.post({ ...entry, id: "a-fresh-id" }, { idempotencyKey: "req-1" });
    expect(again.replayed).toBe(true);
    expect(again.entry).toBe(first.entry);
    expect(l.entries()).toHaveLength(1);
    expect(l.balance("bank")).toBe(700n);
  });

  it("rejects the same key with different content", () => {
    const l = chartLedger();
    l.post(entry, { idempotencyKey: "req-1" });
    expectCode(
      () =>
        l.post(simpleEntry("e2", "2026-10-01", "bank", "capital", 701n), {
          idempotencyKey: "req-1",
        }),
      "IDEMPOTENCY_CONFLICT",
    );
    expectCode(
      () => l.post({ ...entry, memo: "different memo", id: "e9" }, { idempotencyKey: "req-1" }),
      "IDEMPOTENCY_CONFLICT",
    );
    expect(l.entries()).toHaveLength(1);
  });

  it("treats a repeated id with identical content as a retry, with different content as an error", () => {
    const l = chartLedger();
    l.post(entry);
    expect(l.post(entry).replayed).toBe(true);
    expect(l.entries()).toHaveLength(1);
    expectCode(
      () => l.post(simpleEntry("e1", "2026-10-01", "bank", "capital", 701n)),
      "DUPLICATE_ENTRY",
    );
    expectCode(() => l.post(entry, { idempotencyKey: "other-key" }), "DUPLICATE_ENTRY");
  });

  it("lets two different keys post two identical entries", () => {
    const l = chartLedger();
    l.post(entry, { idempotencyKey: "k1" });
    l.post({ ...entry, id: "e2" }, { idempotencyKey: "k2" });
    expect(l.entries()).toHaveLength(2);
    expect(l.balance("bank")).toBe(1400n);
  });

  it("rejects malformed keys", () => {
    const l = chartLedger();
    expectCode(() => l.post(entry, { idempotencyKey: "has space" }), "INVALID_INPUT");
    expectCode(() => l.post(entry, { idempotencyKey: "" }), "INVALID_INPUT");
    expectCode(() => l.post(entry, { idempotencyKey: "k".repeat(200) }), "INVALID_INPUT");
  });

  it("keeps retries safe through a snapshot round trip", () => {
    const l = chartLedger();
    l.post(entry, { idempotencyKey: "req-1" });
    const back = Ledger.fromSnapshot(l.exportSnapshot(), { clock: fakeClock() });
    const again = back.post(entry, { idempotencyKey: "req-1" });
    expect(again.replayed).toBe(true);
    expect(back.entries()).toHaveLength(1);
  });
});

describe("reversals", () => {
  const setup = () => {
    const l = chartLedger();
    l.post({
      id: "e1",
      date: "2026-10-05",
      memo: "Rent with VAT",
      lines: [
        { account: "rent", side: "debit", amountMinor: 200000n },
        { account: "vat", side: "debit", amountMinor: 40000n },
        { account: "bank", side: "credit", amountMinor: 240000n },
      ],
    });
    return l;
  };

  it("posts the exact mirror and restores every balance", () => {
    const l = setup();
    expect(l.balance("bank")).toBe(-240000n);
    const { entry, replayed } = l.reverse("e1", "2026-10-06");
    expect(replayed).toBe(false);
    expect(entry.id).toBe("rev:e1");
    expect(entry.reversesId).toBe("e1");
    expect(entry.lines.map((x) => [x.account, x.side, x.amountMinor])).toEqual([
      ["rent", "credit", 200000n],
      ["vat", "credit", 40000n],
      ["bank", "debit", 240000n],
    ]);
    for (const id of ["bank", "rent", "vat"]) expect(l.balance(id)).toBe(0n);
    expect(l.reversalOf("e1")).toBe(entry);
    expect(l.entry("e1")?.memo).toBe("Rent with VAT"); // the original is untouched
  });

  it("returns the existing reversal for an identical retry, refuses a second one", () => {
    const l = setup();
    const first = l.reverse("e1", "2026-10-06");
    const again = l.reverse("e1", "2026-10-06");
    expect(again.replayed).toBe(true);
    expect(again.entry).toBe(first.entry);
    expectCode(() => l.reverse("e1", "2026-10-07"), "ALREADY_REVERSED");
    expectCode(() => l.reverse("nope", "2026-10-07"), "UNKNOWN_ENTRY");
    expect(l.entries()).toHaveLength(2);
  });

  it("can reverse a reversal to reinstate the original effect", () => {
    const l = setup();
    l.reverse("e1", "2026-10-06");
    const re = l.reverse("rev:e1", "2026-10-07");
    expect(re.entry.id).toBe("rev:rev:e1");
    expect(l.balance("bank")).toBe(-240000n);
    expect(l.balance("rent")).toBe(200000n);
  });

  it("refuses a hand-made reversal that is not an exact mirror", () => {
    const l = setup();
    const mirror = (amount: bigint) => ({
      id: "x1",
      date: "2026-10-06",
      memo: "fake reversal",
      reversesId: "e1",
      lines: [
        { account: "rent", side: "credit" as const, amountMinor: amount },
        { account: "vat", side: "credit" as const, amountMinor: 40000n },
        { account: "bank", side: "debit" as const, amountMinor: amount + 40000n },
      ],
    });
    expectCode(() => l.post(mirror(199999n)), "BAD_REVERSAL");
    // right amounts, wrong account
    expectCode(
      () =>
        l.post({
          ...mirror(200000n),
          lines: [
            { account: "office", side: "credit", amountMinor: 200000n },
            { account: "vat", side: "credit", amountMinor: 40000n },
            { account: "bank", side: "debit", amountMinor: 240000n },
          ],
        }),
      "BAD_REVERSAL",
    );
    // right lines on the same side (not mirrored)
    expectCode(
      () =>
        l.post({
          id: "x2",
          date: "2026-10-06",
          memo: "same side",
          reversesId: "e1",
          lines: [
            { account: "rent", side: "debit", amountMinor: 200000n },
            { account: "vat", side: "debit", amountMinor: 40000n },
            { account: "bank", side: "credit", amountMinor: 240000n },
          ],
        }),
      "BAD_REVERSAL",
    );
    expectCode(() => l.post({ ...mirror(200000n), reversesId: "missing" }), "UNKNOWN_ENTRY");
    l.post(mirror(200000n)); // the genuine mirror is accepted through post() too
    expect(l.reversalOf("e1")?.id).toBe("x1");
  });

  it("refuses a reversal dated before the original", () => {
    const l = setup();
    expectCode(() => l.reverse("e1", "2026-10-04"), "BAD_REVERSAL");
  });

  it("reverses entries that touch accounts deactivated since", () => {
    const l = setup();
    l.setAccountActive("rent", false);
    l.reverse("e1", "2026-10-06");
    expect(l.balance("rent")).toBe(0n);
  });

  it("accepts a custom id, memo and meta", () => {
    const l = setup();
    const { entry } = l.reverse("e1", "2026-10-06", {
      id: "fix-1",
      memo: "Wrong supplier",
      meta: { reason: "typo" },
    });
    expect(entry).toMatchObject({ id: "fix-1", memo: "Wrong supplier", meta: { reason: "typo" } });
  });

  it("clips a long original memo instead of failing", () => {
    const l = chartLedger();
    l.post({ ...simpleEntry("e1", "2026-10-01", "bank", "capital", 5n), memo: "m".repeat(500) });
    const r = l.reverse("e1", "2026-10-02");
    expect(r.entry.memo.length).toBeLessThanOrEqual(500);
    expect(r.entry.memo.startsWith("Reversal of e1: m")).toBe(true);
  });
});

describe("periods", () => {
  const books = () => {
    const l = chartLedger();
    l.post(simpleEntry("sep", "2026-09-15", "bank", "capital", 1000n));
    l.post(simpleEntry("oct", "2026-10-15", "bank", "capital", 2000n));
    return l;
  };

  it("locks a closed month and refuses back-dated postings", () => {
    const l = books();
    l.closePeriod("2026-09", { by: "finance", note: "September reviewed" });
    expect(l.lockedThrough()).toBe("2026-09");
    expect(l.isLocked("2026-09-30")).toBe(true);
    expect(l.isLocked("2026-09")).toBe(true);
    expect(l.isLocked("2026-10-01")).toBe(false);
    expectCode(
      () => l.post(simpleEntry("late", "2026-09-30", "bank", "capital", 1n)),
      "PERIOD_LOCKED",
    );
    expectCode(
      () => l.post(simpleEntry("late", "2026-09-01", "bank", "capital", 1n)),
      "PERIOD_LOCKED",
    );
    l.post(simpleEntry("ok", "2026-10-01", "bank", "capital", 1n));
    expect(l.entry("late")).toBeUndefined();
  });

  it("locks every earlier month too, even ones that were never closed", () => {
    const l = books();
    l.closePeriod("2026-09");
    expectCode(
      () => l.post(simpleEntry("aug", "2026-08-31", "bank", "capital", 1n)),
      "PERIOD_LOCKED",
    );
    expectCode(
      () => l.post(simpleEntry("old", "2019-01-01", "bank", "capital", 1n)),
      "PERIOD_LOCKED",
    );
  });

  it("refuses reversals dated in a locked month", () => {
    const l = books();
    l.closePeriod("2026-09");
    expectCode(() => l.reverse("sep", "2026-09-30"), "PERIOD_LOCKED");
    l.reverse("sep", "2026-10-01"); // the correction goes into the open month
    expect(l.balance("bank")).toBe(2000n);
  });

  it("closes in order: earlier months with entries must be closed first", () => {
    const l = books();
    expectCode(() => l.closePeriod("2026-10"), "PERIOD_ORDER");
    l.closePeriod("2026-09");
    l.closePeriod("2026-10");
    expect(l.lockedThrough()).toBe("2026-10");
    expect(l.periodEvents().map((e) => `${e.action}:${e.period}`)).toEqual([
      "close:2026-09",
      "close:2026-10",
    ]);
  });

  it("lets empty months be skipped: the later close locks the gap", () => {
    const l = books();
    l.closePeriod("2026-09");
    l.post(simpleEntry("dec", "2026-12-10", "bank", "capital", 5n));
    expectCode(() => l.closePeriod("2026-11"), "PERIOD_ORDER"); // October has entries
    l.closePeriod("2026-10");
    l.closePeriod("2026-12"); // November is empty, so it is locked by this close
    expect(l.lockedThrough()).toBe("2026-12");
    expectCode(
      () => l.post(simpleEntry("nov", "2026-11-15", "bank", "capital", 1n)),
      "PERIOD_LOCKED",
    );
    expect(l.isLocked("2026-11")).toBe(true);
    // November has no close of its own, so reopening it directly is refused: December goes first.
    expectCode(() => l.reopen("2026-11", { reason: "r" }), "PERIOD_ORDER");
  });

  it("is idempotent for a month that is already locked", () => {
    const l = books();
    const first = l.closePeriod("2026-09", { note: "n" });
    const again = l.closePeriod("2026-09");
    expect(again.replayed).toBe(true);
    expect(again.event).toBe(first.event);
    const n = l.records().length;
    l.closePeriod("2026-08"); // earlier than the frontier, already locked
    expect(l.records()).toHaveLength(n);
  });

  it("validates the period text", () => {
    const l = books();
    expectCode(() => l.closePeriod("2026-13"), "INVALID_INPUT");
    expectCode(() => l.closePeriod("2026-9"), "INVALID_INPUT");
    expectCode(() => l.closePeriod("2026-09-01"), "INVALID_INPUT");
    expectCode(() => l.isLocked("nonsense"), "INVALID_INPUT");
    expectCode(() => l.closePeriod("2026-09", { note: "bad\nnote" }), "INVALID_INPUT");
  });

  it("reopens only with a reason, latest first, and records it", () => {
    const l = books();
    l.closePeriod("2026-09");
    l.closePeriod("2026-10");
    expectCode(() => l.reopen("2026-10", { reason: "" }), "INVALID_INPUT");
    expectCode(() => l.reopen("2026-09", { reason: "late invoice" }), "PERIOD_ORDER");
    expectCode(() => l.reopen("2026-11", { reason: "never closed" }), "NOT_CLOSED");
    const ev = l.reopen("2026-10", { reason: "supplier credit note", by: "cfo" });
    expect(ev.event).toMatchObject({
      action: "reopen",
      period: "2026-10",
      note: "supplier credit note",
      by: "cfo",
    });
    expect(l.lockedThrough()).toBe("2026-09");
    l.post(simpleEntry("fix", "2026-10-20", "bank", "capital", 3n));
    l.closePeriod("2026-10");
    l.reopen("2026-10", { reason: "again" });
    l.reopen("2026-09", { reason: "and again" });
    expect(l.lockedThrough()).toBeUndefined();
    expect(l.periodEvents().map((e) => `${e.action}:${e.period}`)).toEqual([
      "close:2026-09",
      "close:2026-10",
      "reopen:2026-10",
      "close:2026-10",
      "reopen:2026-10",
      "reopen:2026-09",
    ]);
    expectCode(() => l.reopen("2026-09", { reason: "nothing left" }), "NOT_CLOSED");
  });

  it("keeps the reopen visible in the tamper-evident log", () => {
    const l = books();
    l.closePeriod("2026-09");
    const before = l.headHash();
    l.reopen("2026-09", { reason: "r" });
    expect(l.headHash()).not.toBe(before);
    expect(l.records().some((r) => r.type === "period-reopen")).toBe(true);
    const back = Ledger.fromSnapshot(l.exportSnapshot());
    expect(back.periodEvents().map((e) => e.action)).toEqual(["close", "reopen"]);
  });
});

describe("foreign exchange through clearing accounts", () => {
  const fxLedger = () => {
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
    acct("capital", "3000", "equity", "USD");
    l.post({
      id: "cap",
      date: "2026-10-01",
      memo: "Capital",
      lines: [
        { account: "bank-usd", side: "debit", amountMinor: 1000000n },
        { account: "capital", side: "credit", amountMinor: 1000000n },
      ],
    });
    return l;
  };
  const convert = (id: string, usd: bigint, eur: bigint): NewEntry => ({
    id,
    date: "2026-10-02",
    memo: "Convert USD to EUR",
    lines: [
      { account: "bank-eur", side: "debit", amountMinor: eur },
      { account: "fx-eur", side: "credit", amountMinor: eur },
      { account: "fx-usd", side: "debit", amountMinor: usd },
      { account: "bank-usd", side: "credit", amountMinor: usd },
    ],
  });

  it("books a conversion with each currency balanced on its own", () => {
    const l = fxLedger();
    l.post(convert("fx1", 100000n, 92000n));
    expect(l.balance("bank-usd")).toBe(900000n);
    expect(l.balance("bank-eur")).toBe(92000n);
    // clearing accounts hold the two legs: USD debit (negative as a credit-normal equity account), EUR credit
    expect(l.balance("fx-usd")).toBe(-100000n);
    expect(l.balance("fx-eur")).toBe(92000n);
  });

  it("refuses a multi-currency entry that skips a clearing account", () => {
    const l = fxLedger();
    // Each currency balances, but nothing ties them together: an implicit conversion.
    const e = expectCode(
      () =>
        l.post({
          id: "fx-bad",
          date: "2026-10-02",
          memo: "no clearing",
          lines: [
            { account: "bank-eur", side: "debit", amountMinor: 92000n },
            { account: "bank-eur", side: "credit", amountMinor: 92000n },
            { account: "bank-usd", side: "debit", amountMinor: 5n },
            { account: "capital", side: "credit", amountMinor: 5n },
          ],
        }),
      "FX_CLEARING_REQUIRED",
    );
    expect(e.message).toContain("EUR");
    expect(e.message).toContain("USD");
  });

  it("refuses a multi-currency entry that touches only one clearing account", () => {
    const l = fxLedger();
    const e = expectCode(
      () =>
        l.post({
          id: "fx-half",
          date: "2026-10-02",
          memo: "half",
          lines: [
            { account: "bank-eur", side: "debit", amountMinor: 92000n },
            { account: "fx-eur", side: "credit", amountMinor: 92000n },
            { account: "bank-usd", side: "debit", amountMinor: 5n },
            { account: "capital", side: "credit", amountMinor: 5n },
          ],
        }),
      "FX_CLEARING_REQUIRED",
    );
    expect(e.message).toContain("USD");
  });

  it("refuses an entry that does not balance in one of its currencies", () => {
    const l = fxLedger();
    // USD and EUR amounts are not compared with each other, but each must balance by itself.
    expectCode(
      () =>
        l.post({
          id: "fx-unbal",
          date: "2026-10-02",
          memo: "eur short",
          lines: [
            { account: "bank-eur", side: "debit", amountMinor: 92000n },
            { account: "fx-eur", side: "credit", amountMinor: 91999n },
            { account: "fx-usd", side: "debit", amountMinor: 100000n },
            { account: "bank-usd", side: "credit", amountMinor: 100000n },
          ],
        }),
      "UNBALANCED",
    );
  });

  it("needs a designated clearing account for each currency", () => {
    const l = new Ledger({ clock: fakeClock() });
    l.addAccount({ id: "usd", code: "1", name: "usd", type: "asset", currency: "USD" });
    l.addAccount({ id: "eur", code: "2", name: "eur", type: "asset", currency: "EUR" });
    l.addAccount({ id: "u2", code: "3", name: "u2", type: "equity", currency: "USD" });
    l.addAccount({ id: "e2", code: "4", name: "e2", type: "equity", currency: "EUR" });
    expectCode(
      () =>
        l.post({
          id: "x",
          date: "2026-10-02",
          memo: "x",
          lines: [
            { account: "usd", side: "debit", amountMinor: 1n },
            { account: "u2", side: "credit", amountMinor: 1n },
            { account: "eur", side: "debit", amountMinor: 1n },
            { account: "e2", side: "credit", amountMinor: 1n },
          ],
        }),
      "FX_CLEARING_REQUIRED",
    );
  });

  it("lets single-currency entries use a clearing account (revaluation)", () => {
    const l = fxLedger();
    l.addAccount({ id: "fx-gain", code: "7000", name: "FX gain", type: "equity", currency: "USD" });
    l.post({
      id: "reval",
      date: "2026-10-31",
      memo: "Revaluation",
      lines: [
        { account: "fx-usd", side: "debit", amountMinor: 3n },
        { account: "fx-gain", side: "credit", amountMinor: 3n },
      ],
    });
    expect(l.balance("fx-usd")).toBe(-3n);
  });

  it("reverses a conversion exactly", () => {
    const l = fxLedger();
    l.post(convert("fx1", 100000n, 92000n));
    l.reverse("fx1", "2026-10-03");
    expect(l.balance("bank-usd")).toBe(1000000n);
    expect(l.balance("bank-eur")).toBe(0n);
    expect(l.balance("fx-usd")).toBe(0n);
    expect(l.balance("fx-eur")).toBe(0n);
  });
});

describe("balances", () => {
  it("returns natural-sign balances, rolls headers up and honours asOf", () => {
    const l = chartLedger();
    l.post({
      id: "e1",
      date: "2026-10-01",
      memo: "m",
      lines: [
        { account: "rent", side: "debit", amountMinor: 700n },
        { account: "software", side: "debit", amountMinor: 300n },
        { account: "bank", side: "credit", amountMinor: 1000n },
      ],
    });
    l.post(simpleEntry("e2", "2026-10-10", "office", "bank", 50n));
    expect(l.balance("rent")).toBe(700n);
    expect(l.balance("opex")).toBe(1050n);
    expect(l.balance("opex", { asOf: "2026-10-05" })).toBe(1000n);
    expect(l.balance("opex", { asOf: "2026-09-30" })).toBe(0n);
    expect(l.balance("bank")).toBe(-1050n); // overdrawn asset shows negative
    expectCode(() => l.balance("ghost"), "UNKNOWN_ACCOUNT");
    expectCode(() => l.balance("bank", { asOf: "soon" }), "INVALID_INPUT");
  });
});

describe("clock", () => {
  it("rejects an invalid clock reading without changing the ledger", () => {
    const l = new Ledger({ clock: { now: () => new Date(Number.NaN) } });
    expectCode(
      () => l.addAccount({ id: "a", code: "1", name: "A", type: "asset", currency: "USD" }),
      "INVALID_INPUT",
    );
    expect(l.records()).toHaveLength(0);
  });

  it("stamps records from the injected clock", () => {
    const l = new Ledger({ clock: fakeClock("2030-01-01T00:00:00.000Z") });
    l.addAccount({ id: "a", code: "1", name: "A", type: "asset", currency: "USD" });
    expect(l.records().map((r) => r.at)).toEqual([
      "2030-01-01T00:00:00.000Z",
      "2030-01-01T00:00:01.000Z",
    ]);
  });
});

describe("sample chart", () => {
  it("builds a valid chart", () => {
    const l = chartLedger();
    expect(l.accounts()).toHaveLength(smallBusinessChart().length);
  });
});
