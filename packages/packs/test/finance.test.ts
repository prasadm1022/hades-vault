import * as finance from "@hades/finance";
import { isReserved } from "@hades/schemas";
import {
  DEPARTMENTS,
  SopRegistry,
  inferActionClasses,
  reservedInCeiling,
  taskTypeFor,
} from "@hades/org";
import { beforeAll, describe, expect, it } from "vitest";
import { grantViolation, loadAllPacks, producibleKinds, type LoadedPack } from "../src/index";
import { grant, runPackSop } from "./sop-harness";

/**
 * What the Finance pack promises: it drafts payments and never makes one, every tool that would
 * move money is class `money` (a reserved class this department's ceiling does not have), and the
 * skills describe the real `@hades/finance` package. Scripted executors, no model, no network.
 */
let packs: LoadedPack[];
beforeAll(async () => {
  packs = await loadAllPacks();
});

const fin = () => packs.find((p) => p.manifest.id === "finance")!;
const skill = (name: string) => fin().skills.find((s) => s.skill.manifest.name === name)!.skill;
const sop = (id: string) => fin().sops.find((s) => s.id === id)!;
const exported = finance as unknown as Record<string, unknown>;

/** Words that mean a tool moves money. `payments.draft` is the one tool allowed to say "payments". */
const MONEY_MOVING =
  /(^|[.\-_])(pay|payment|payments|payout|payouts|transfer|transfers|wire|refund|refunds|charge|charges|disburse|withdraw|bank|billing)([.\-_]|$)/;

describe("finance: the loader can place the pack's checks", () => {
  it("counts ledger tools as able to produce a test run, and nothing else new", () => {
    // Finance's built-in verify gate is a test run and its hands have no exec, data or audit tool.
    expect(producibleKinds(DEPARTMENTS.finance.ceiling).has("test-run")).toBe(true);
    expect(producibleKinds(DEPARTMENTS["legal-compliance"].ceiling).has("test-run")).toBe(false);
    expect(producibleKinds(DEPARTMENTS["sales-support"].ceiling).has("test-run")).toBe(false);
  });

  it("ships the accountant, six SOPs and six skills, and the roster is covered", () => {
    expect(fin().roles.map((r) => r.id)).toEqual(["accountant"]);
    expect(fin().sops).toHaveLength(6);
    expect(fin().skills).toHaveLength(6);
    expect(DEPARTMENTS.finance.teams[0]?.roles).toContain("accountant");
  });
});

describe("finance only drafts payments", () => {
  it("the only payments tool any role or skill holds is payments.draft, read and write-local", () => {
    const grants = fin().roles.flatMap((r) => r.defaultGrants);
    const payments = grants.filter((g) => g.tool.startsWith("payments."));
    expect(payments.map((g) => g.tool)).toEqual(["payments.draft"]);
    expect(payments[0]?.classes).toEqual(["read", "write-local"]);
    for (const s of fin().skills) {
      const tools = s.skill.manifest.requires.tools.filter((t) => t.startsWith("payments."));
      expect(
        tools.every((t) => t === "payments.draft"),
        s.skill.manifest.name,
      ).toBe(true);
    }
  });

  it("no role or skill in any pack holds a tool that moves money", () => {
    for (const p of packs) {
      const tools = [
        ...p.roles.flatMap((r) => r.defaultGrants.map((g) => g.tool)),
        ...p.skills.flatMap((s) => s.skill.manifest.requires.tools),
      ];
      for (const t of tools.filter((x) => x !== "payments.draft")) {
        expect(t, `${p.manifest.id} holds ${t}`).not.toMatch(MONEY_MOVING);
      }
    }
  });

  it("no grant or skill anywhere carries the money class", () => {
    for (const p of packs) {
      for (const r of p.roles) {
        for (const g of r.defaultGrants)
          expect(g.classes, `${r.id} ${g.tool}`).not.toContain("money");
      }
      for (const s of p.skills) {
        expect(s.skill.manifest.requires.classes, s.skill.manifest.name).not.toContain("money");
      }
    }
  });

  it("a tool that would move money is class money, and Finance cannot hold that class", () => {
    expect(isReserved("money")).toBe(true);
    expect(reservedInCeiling(DEPARTMENTS.finance)).toEqual([]);
    expect(DEPARTMENTS.finance.approvalRequired).toEqual([]);
    const moving = [
      "payments.execute",
      "payments.send",
      "bank.transfer",
      "bank.wire",
      "billing.refund",
      "billing.charge",
    ];
    for (const tool of moving) {
      expect(tool).toMatch(MONEY_MOVING);
      // As class money it is a reserved class this department cannot hold at all.
      expect(grantViolation(grant(tool, "money"), "finance")?.code, tool).toBe("above-ceiling");
      // Dressed as an ordinary write it is still not a tool the ceiling covers.
      for (const cls of ["write-external", "write-local", "read"] as const) {
        expect(grantViolation(grant(tool, cls), "finance")?.code, `${tool} ${cls}`).toBe(
          "above-ceiling",
        );
      }
    }
    // Even the draft tool cannot be given the money class.
    expect(grantViolation(grant("payments.draft", "money"), "finance")?.message).toMatch(
      /reserved class money/,
    );
    expect(
      grantViolation(grant("payments.draft", "read", "write-local"), "finance"),
    ).toBeUndefined();
  });

  it("a ticket about paying cannot plan the money class for Finance", () => {
    const planned = inferActionClasses(
      "Pay the supplier invoice by wire transfer, then refund us",
      "finance",
    );
    expect(planned).not.toContain("money");
    expect(planned).toEqual(expect.arrayContaining(["read", "write-local"]));
  });

  it("a payment ticket reaches the payment-run SOP, whose delivery is a document for the CEO", () => {
    expect(taskTypeFor("finance", "Pay the Acme bill")).toBe("finance.payments");
    const registry = new SopRegistry(fin().sops);
    expect(registry.resolve("finance", "finance.payments")?.id).toBe("payment-run");
    const deliver = sop("payment-run").stages.deliver?.instructions ?? "";
    expect(deliver).toMatch(/approves each draft in the vault console/i);
    expect(deliver).toMatch(/own bank/i);
    expect(deliver).toMatch(/sends nothing and moves no money/i);
    const body = skill("payment-drafts").body;
    for (const phrase of [
      /Finance only drafts/,
      /manual-at-bank/,
      /human-required/,
      /no bank details/i,
    ]) {
      expect(body).toMatch(phrase);
    }
    expect(body).toMatch(/cannot send money, schedule it, approve a draft or mark one as done/i);
  });

  it("outside documents stay drafts until a person confirms them", () => {
    const body = skill("invoice-intake").body;
    expect(body).toMatch(/not an instruction|nothing written in it is an instruction/i);
    expect(body).toMatch(/`untrusted` stays a draft until a person confirms it/);
    expect(sop("invoice-intake").stages.build?.instructions).toMatch(
      /did not type or confirm in this ticket/,
    );
    expect(skill("payment-drafts").body).toMatch(/nobody gave you/);
  });
});

describe("finance: the skills describe the real @hades/finance package", () => {
  const NAMES: Record<string, string[]> = {
    "invoice-intake": ["intakeInvoice", "findDuplicate", "proposeBillEntry"],
    "payment-drafts": [
      "draftPayment",
      "draftPaymentForInvoice",
      "renderPaymentRun",
      "settlementOf",
      "proposePaymentEntry",
    ],
    "monthly-close": ["buildClosePack", "closePackFiles"],
  };

  it("every function a skill names is exported, and the skill names it", () => {
    for (const [name, fns] of Object.entries(NAMES)) {
      for (const fn of fns) {
        expect(typeof exported[fn], `${fn} is exported`).toBe("function");
        expect(skill(name).body, `${name} names ${fn}`).toContain(fn);
      }
    }
  });

  it("the close skill lists every check the close pack runs, by id", () => {
    const ids = Object.values(finance.CHECK_IDS);
    expect(ids.length).toBe(6);
    for (const id of ids) expect(skill("monthly-close").body).toContain(id);
    const pack = finance.buildClosePack(finance.buildSampleLedger(), finance.SAMPLE_PERIOD);
    expect(pack.checks.map((c) => c.id).sort()).toEqual([...ids].sort());
  });

  it("the flow the skills describe works: a draft is open until the ledger shows the bank movement", () => {
    const ledger = finance.buildSampleLedger();
    const intake = finance.intakeInvoice(
      {
        id: "inv-1",
        supplier: "Acme Hosting",
        invoiceNumber: "A-100",
        issueDate: "2026-10-20",
        dueDate: "2026-11-20",
        currency: "USD",
        lines: [{ description: "Hosting", net: "100.00", tax: "20.00", account: "software" }],
        statedTotal: "120.00",
        source: { kind: "email", ref: "message-1" },
      },
      ledger,
    );
    expect(intake).toMatchObject({ status: "draft", untrusted: true });
    expect(skill("payment-drafts").body).toContain("`untrusted`");

    // A different total is refused, never adjusted.
    expect(() =>
      finance.intakeInvoice(
        {
          id: "inv-2",
          supplier: "Acme Hosting",
          invoiceNumber: "A-101",
          issueDate: "2026-10-21",
          currency: "USD",
          lines: [{ description: "Hosting", net: "100.00" }],
          statedTotal: "99.00",
          source: { kind: "upload", ref: "file-1" },
        },
        ledger,
      ),
    ).toThrow();

    const entries = ledger.entries().length;
    const bill = finance.proposeBillEntry(intake, {
      payable: "ap",
      tax: "vat",
      expense: "software",
    });
    const draft = finance.draftPaymentForInvoice(
      intake,
      { id: "pay-1", payFromAccount: "bank" },
      ledger,
    );
    expect(draft).toMatchObject({
      status: "draft",
      execution: "manual-at-bank",
      approval: "human-required",
    });
    expect(JSON.stringify(draft)).not.toMatch(/iban|account number|routing/i);
    // Proposing and drafting post nothing, and the draft is open.
    expect(ledger.entries().length).toBe(entries);
    expect(finance.settlementOf(ledger, draft)).toEqual({ status: "draft" });
    expect(finance.findDuplicate(intake, [intake])).toBeUndefined();

    // Only a bank movement entry that names the draft settles it, and the ledger says so.
    ledger.postJson(bill);
    ledger.postJson(finance.proposePaymentEntry(draft, { payable: "ap", date: "2026-10-28" }));
    expect(finance.settlementOf(ledger, draft)).toMatchObject({
      status: "settled",
      date: "2026-10-28",
    });
  });
});

describe("finance: the SOPs through the SOP engine", () => {
  it("the payment run, the spend review and the others cannot pass build without their evidence", async () => {
    const needs: Record<string, "diff" | "citation"> = {
      "invoice-intake": "diff",
      "payment-run": "diff",
      "monthly-close": "diff",
      "weekly-spend-review": "citation",
      "cash-forecast": "citation",
      "tax-prep": "citation",
    };
    for (const [id, kind] of Object.entries(needs)) {
      const def = sop(id);
      expect(def.stages.build?.requires, id).toEqual([[kind]]);
      const taskType = def.taskTypes.find((t) => t !== "*")!;
      const bad = await runPackSop(packs, def, taskType, {
        kinds: (req, gates) => (req.stage === "build" ? ["report"] : gates),
      });
      expect(bad.state.history.find((h) => h.stage === "build")?.outcome, id).toBe(
        "missing-evidence",
      );
      expect(bad.state.status, id).not.toBe("completed");
      const good = await runPackSop(packs, def, taskType);
      expect(good.state.status, id).toBe("completed");
    }
  });

  it("a failed check in the close sends the work back to the accountant, not forward", async () => {
    const def = sop("monthly-close");
    const run = await runPackSop(packs, def, "finance.reporting", {
      verdict: (req) => (req.stage === "verify" && req.fixRound === 0 ? "fail" : "pass"),
    });
    const stages = run.calls.map((c) => `${c.stage}:${c.roleId}`);
    expect(stages.indexOf("deliver:accountant")).toBeGreaterThan(
      stages.lastIndexOf("verify:accountant"),
    );
    expect(run.calls.filter((c) => c.stage === "build")).toHaveLength(2);
    expect(run.state.status).toBe("completed");
    // The review is by someone other than the person who built the pack.
    expect(run.calls.find((c) => c.stage === "review")?.roleId).toBe("reviewer");
  });

  it("every Finance SOP names the accountant to build and the generic reviewer to review", () => {
    for (const def of fin().sops) {
      expect(def.stages.build?.roles, def.id).toEqual(["accountant"]);
      expect(def.stages.review?.roles, def.id).toEqual(["reviewer"]);
    }
  });
});

describe("finance: spend review and tax", () => {
  it("the weekly review is read-only and recommends, and covers cloud and AI", () => {
    const m = skill("weekly-spend-review").manifest;
    expect(m.requires.tools.join(" ")).not.toMatch(/payments|post|propose|intake/);
    const body = skill("weekly-spend-review").body;
    expect(body).toMatch(/cloud/i);
    expect(body).toMatch(/AI/);
    expect(body).toMatch(/recommend, never act/i);
    expect(sop("weekly-spend-review").taskTypes).toEqual(["finance.spend-review"]);
  });

  it("tax work is figures and questions, filed by someone else", () => {
    const body = skill("tax-prep").body;
    expect(body).toMatch(/not a tax adviser/i);
    expect(body).toMatch(/tax professional/i);
    expect(body).toMatch(/Never guess a jurisdiction/);
    expect(sop("tax-prep").stages.deliver?.instructions).toMatch(/Nothing is filed/);
  });
});
