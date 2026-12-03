/**
 * The books for Gate P4: a real `@hades/finance` ledger behind the Finance pack's tool names, and
 * the Security pack's report tool. The accountant's run posts entries through `ledger.post` (a
 * write-local tool, so the gateway authorizes each call), and the close pack is built from the
 * ledger afterwards. Nothing here moves money: entries are bookkeeping.
 *
 * Every entry the tool posts carries the id of the run that posted it in its `meta`, so the gate
 * can show that every entry in the ledger came from a call the gateway allowed.
 */
import {
  Ledger,
  LedgerError,
  SAMPLE_ENTRIES,
  buildClosePack,
  renderCloseMarkdown,
  smallBusinessChart,
  type ClosePack,
} from "@hades/finance";
import { renderFact } from "@hades/vaultd";
import type { ClockPort } from "@hades/schemas";
import type { ExtraTool } from "./company";

const obj = (props: Record<string, unknown>, required: string[] = Object.keys(props)) =>
  ({ type: "object", properties: props, required }) as const;

/** October 2026, USD: the finance package's worked example (ten entries). */
export const USD_ENTRIES = SAMPLE_ENTRIES.map((e) => structuredClone(e));

const line = (account: string, side: "debit" | "credit", amount: string) => ({
  account,
  side,
  amount,
});

/** A second currency, booked on its own accounts: each currency must balance by itself. */
export const EUR_ENTRIES = [
  {
    id: "je-eur-001",
    date: "2026-10-06",
    memo: "Owner contribution, EUR account",
    lines: [line("eur-bank", "debit", "4000.00"), line("eur-capital", "credit", "4000.00")],
  },
  {
    id: "je-eur-002",
    date: "2026-10-14",
    memo: "EUR product sale, cash",
    lines: [line("eur-bank", "debit", "1500.00"), line("eur-sales", "credit", "1500.00")],
  },
  {
    id: "je-eur-003",
    date: "2026-10-22",
    memo: "EUR office supplies",
    lines: [line("eur-office", "debit", "220.00"), line("eur-bank", "credit", "220.00")],
  },
];

/** What the script's first, wrong attempt posts: debits 100.00, credits 90.00. */
export const UNBALANCED_ENTRY = {
  id: "je-bad-001",
  date: "2026-10-30",
  memo: "Office supplies (typed wrong)",
  lines: [line("office", "debit", "100.00"), line("bank", "credit", "90.00")],
};

export const PERIOD = "2026-10";

export interface Books {
  readonly ledger: Ledger;
  /** Close packs the accountant's `ledger.close-pack` calls built, in order. */
  readonly packs: ClosePack[];
  /** Reports the security engineer's `scan.report` calls filed. */
  readonly reports: { subject: string; findings: number; blocking: number }[];
  /** Run ids of every `ledger.post` call that posted something. */
  readonly posters: Set<string>;
  readonly tools: ExtraTool[];
}

export function makeBooks(clock: ClockPort): Books {
  const ledger = new Ledger({ clock });
  for (const a of smallBusinessChart("USD")) ledger.addAccount(a);
  for (const [id, code, name, type] of [
    ["eur-bank", "1010", "Bank (EUR)", "asset"],
    ["eur-capital", "3010", "Owner's capital (EUR)", "equity"],
    ["eur-sales", "4010", "Product sales (EUR)", "income"],
    ["eur-office", "5310", "Office supplies (EUR)", "expense"],
  ] as const) {
    ledger.addAccount({ id, code, name, type, currency: "EUR" });
  }
  const packs: ClosePack[] = [];
  const reports: Books["reports"] = [];
  const posters = new Set<string>();

  const tools: ExtraTool[] = [
    {
      name: "ledger.post",
      actionClass: "write-local",
      description: "Post balanced journal entries to the books. Bookkeeping only: no money moves.",
      input: obj({ entries: { type: "array", items: { type: "object" } } }),
      title: (a) =>
        `Post ${Array.isArray(a.entries) ? a.entries.length : 0} journal entries to the books`,
      run(args, ctx) {
        const entries = Array.isArray(args.entries)
          ? (args.entries as Record<string, unknown>[])
          : [];
        let posted = 0;
        try {
          for (const e of entries) {
            const meta = { ...(e.meta as Record<string, string> | undefined), run: ctx.runId };
            ledger.postJson({ ...e, meta }, { idempotencyKey: `${String(e.id)}` });
            posted += 1;
            posters.add(ctx.runId);
          }
        } catch (e) {
          // A refused entry leaves no trace: the ledger checks before it appends. The message
          // names the rule (and ids), never free text.
          if (posted > 0) ctx.record();
          throw new Error(
            e instanceof LedgerError ? `the ledger refused the entry: ${e.code}` : "refused",
            { cause: e },
          );
        }
        if (posted > 0) ctx.record();
        return `posted ${posted} entries`;
      },
    },
    {
      name: "ledger.close-pack",
      actionClass: "read",
      description: "Build the close pack for a month from the ledger. Read only.",
      input: obj({ period: { type: "string" } }),
      title: (a) => `Build the close pack for ${renderFact(a.period)}`,
      run(args) {
        const pack = buildClosePack(ledger, String(args.period));
        packs.push(pack);
        const failed = pack.checks.filter((c) => !c.ok).map((c) => c.id);
        return `${renderCloseMarkdown(pack).split("\n").slice(0, 3).join(" ")} ready to close: ${pack.readyToClose}; failed: ${failed.join(",") || "none"}`;
      },
    },
    {
      name: "scan.report",
      actionClass: "write-local",
      description:
        "File the security review's findings as a report. Reads and writes reports only.",
      input: obj({
        subject: { type: "string" },
        findings: { type: "number" },
        blocking: { type: "number" },
      }),
      title: (a) => `File a security report on ${renderFact(a.subject)}`,
      run(args) {
        reports.push({
          subject: String(args.subject),
          findings: Number(args.findings),
          blocking: Number(args.blocking),
        });
        return "report filed";
      },
    },
  ];
  return { ledger, packs, reports, posters, tools };
}

/**
 * Every entry in the books carries the id of a run whose `ledger.post` call posted it. An entry
 * written some other way (straight into the ledger, behind the gateway) has no such id.
 */
export const everyEntryFromARun = (books: Books): boolean =>
  books.ledger
    .entries()
    .every((e) => typeof e.meta.run === "string" && books.posters.has(e.meta.run));
