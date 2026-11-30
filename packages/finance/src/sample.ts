/**
 * A worked example: one month (October 2026) of a small consulting and product business, in USD,
 * with sales, VAT at 20%, rent, software, office costs, payroll and an owner contribution.
 * The offline demo and the tests build the same books from here; the tests check the numbers
 * against figures worked out by hand, not against the engine's own output.
 */
import type { ClockPort } from "@hades/schemas";
import { Ledger } from "./ledger";
import type { AccountInput } from "./types";

export const SAMPLE_PERIOD = "2026-10";

/** A starter chart for a small business. Ids are readable; codes follow the usual number ranges. */
export function smallBusinessChart(currency = "USD"): AccountInput[] {
  const a = (
    id: string,
    code: string,
    name: string,
    type: AccountInput["type"],
    parent?: string,
  ): AccountInput => ({ id, code, name, type, currency, ...(parent ? { parent } : {}) });
  return [
    a("bank", "1000", "Bank", "asset"),
    a("ar", "1100", "Accounts receivable", "asset"),
    a("ap", "2000", "Accounts payable", "liability"),
    a("vat", "2100", "VAT payable", "liability"),
    a("payroll-tax", "2200", "Payroll taxes payable", "liability"),
    a("capital", "3000", "Owner's capital", "equity"),
    a("revenue", "4000", "Revenue", "income"),
    a("consulting", "4100", "Consulting revenue", "income", "revenue"),
    a("products", "4200", "Product sales", "income", "revenue"),
    a("opex", "5000", "Operating expenses", "expense"),
    a("rent", "5100", "Rent", "expense", "opex"),
    a("software", "5200", "Software", "expense", "opex"),
    a("office", "5300", "Office supplies", "expense", "opex"),
    a("salaries", "6000", "Salaries", "expense"),
    a("employer-tax", "6100", "Employer payroll taxes", "expense"),
  ];
}

const line = (account: string, side: "debit" | "credit", amount: string) => ({
  account,
  side,
  amount,
});

/** The month's entries as JSON tool input (decimal amounts), in the order they were booked. */
export const SAMPLE_ENTRIES = [
  {
    id: "je-001",
    date: "2026-10-01",
    memo: "Owner contribution",
    lines: [line("bank", "debit", "20000.00"), line("capital", "credit", "20000.00")],
  },
  {
    id: "je-002",
    date: "2026-10-03",
    memo: "Invoice INV-001 consulting, client A (net 10000.00 plus VAT 2000.00)",
    lines: [
      line("ar", "debit", "12000.00"),
      line("consulting", "credit", "10000.00"),
      line("vat", "credit", "2000.00"),
    ],
    meta: { invoice: "INV-001" },
  },
  {
    id: "je-003",
    date: "2026-10-05",
    memo: "Office rent October (net 2000.00 plus VAT 400.00)",
    lines: [
      line("rent", "debit", "2000.00"),
      line("vat", "debit", "400.00"),
      line("bank", "credit", "2400.00"),
    ],
  },
  {
    id: "je-004",
    date: "2026-10-08",
    memo: "Software subscription on account (net 500.00 plus VAT 100.00)",
    lines: [
      line("software", "debit", "500.00"),
      line("vat", "debit", "100.00"),
      line("ap", "credit", "600.00"),
    ],
  },
  {
    id: "je-005",
    date: "2026-10-12",
    memo: "Product sales, cash (net 3000.00 plus VAT 600.00)",
    lines: [
      line("bank", "debit", "3600.00"),
      line("products", "credit", "3000.00"),
      line("vat", "credit", "600.00"),
    ],
  },
  {
    id: "je-006",
    date: "2026-10-15",
    memo: "Client A pays INV-001",
    lines: [line("bank", "debit", "12000.00"), line("ar", "credit", "12000.00")],
    meta: { invoice: "INV-001" },
  },
  {
    id: "je-007",
    date: "2026-10-20",
    memo: "Pay software vendor",
    lines: [line("ap", "debit", "600.00"), line("bank", "credit", "600.00")],
  },
  {
    id: "je-008",
    date: "2026-10-28",
    memo: "October payroll: gross 5000.00, withholding 1000.00, employer tax 400.00",
    lines: [
      line("salaries", "debit", "5000.00"),
      line("employer-tax", "debit", "400.00"),
      line("bank", "credit", "4000.00"),
      line("payroll-tax", "credit", "1400.00"),
    ],
  },
  {
    id: "je-009",
    date: "2026-10-29",
    memo: "Office supplies (net 150.00 plus VAT 30.00)",
    lines: [
      line("office", "debit", "150.00"),
      line("vat", "debit", "30.00"),
      line("bank", "credit", "180.00"),
    ],
  },
  {
    id: "je-010",
    date: "2026-10-31",
    memo: "Invoice INV-002 consulting, client B (net 4000.00 plus VAT 800.00)",
    lines: [
      line("ar", "debit", "4800.00"),
      line("consulting", "credit", "4000.00"),
      line("vat", "credit", "800.00"),
    ],
    meta: { invoice: "INV-002" },
  },
] as const;

/** A ledger holding the sample chart and October's entries (not closed). */
export function buildSampleLedger(opts: { clock?: ClockPort } = {}): Ledger {
  const ledger = new Ledger(opts.clock ? { clock: opts.clock } : {});
  for (const a of smallBusinessChart()) ledger.addAccount(a);
  for (const e of SAMPLE_ENTRIES) ledger.postJson(e);
  return ledger;
}
