/**
 * Gate P4, part two: fourteen simulated days on a fake clock, in the same world (vault, vaultd,
 * org, books) the goal ran in. Nothing sleeps: the clock jumps to 09:00 of each day and a handful
 * of real agent runs go through the real gateway, which is the periodic activity an audit log has
 * to survive.
 *
 *   every day   a bookkeeping run posts one entry through `ledger.post`; the paper desk feeds the
 *               day's session to the paper clock; the ledger's head hash is written to the audit log
 *   days 3, 10  a draft pull request on a policy receipt (no card)
 *   days 5, 12  a staging deploy: a reserved action, stopped on a card the person approves
 *   day 7       a payment the person denies; the weekly audit and the first pinned anchor
 *   day 8       a budget move inside the 20% limit
 *   day 9       a paper-order attempt nobody answers: the card expires to deny
 *   day 11      a kill-switch drill: nothing runs while it is on; the person resets it
 *   day 14      the final audit, and every way of tampering with the log
 *
 * What it proves is about the machinery on a scripted fortnight. It is not a soak: a real fourteen
 * days of wall-clock running, with a real model and real load, is still outstanding.
 */
import { Ledger } from "@hades/finance";
import type { CompanyRig, Effect } from "./company";
import { HUMAN } from "./company";
import type { Books } from "./p4-books";
import {
  auditOf,
  envelopeRows,
  ledgerRows,
  tamperCases,
  type Anchor,
  type AuditOutcome,
  type TamperCase,
} from "./p4-audit";
import type { DeskResult } from "./p4-desk";
import { CARD_TTL_MS, STEP_UP, type Turn } from "./rig";
import type { Grant } from "@hades/schemas";
import { PaperClock, type PaperClockSummary } from "@hades/trading";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const g = (tool: string, cls: Grant["classes"][number]): Grant => ({
  tool,
  classes: [cls],
  constraints: {},
});
const say = (text: string) => ({ text });
const call = (name: string, input: Record<string, unknown>) => ({ toolUses: [{ name, input }] });

export interface SoakDay {
  day: number;
  date: string;
  did: string[];
}

export interface SoakReport {
  days: number;
  from: string;
  to: string;
  daily: SoakDay[];
  /** Agent runs through the gateway during the fortnight. */
  runs: number;
  cards: { approved: number; denied: number; expired: number };
  /** Tools that really ran in the fortnight with an approved card behind them. */
  reservedRan: string[];
  /** Tools whose runs were refused or never ran (the denied payment, the unanswered paper order). */
  neverRan: string[];
  anchors: { day: number; seq: number }[];
  weekly: { day: number; ok: boolean; entries: number }[];
  final: {
    ok: boolean;
    exit: 0 | 1;
    entries: number;
    coverageOk: boolean;
    checks: { id: string; status: string; detail: string }[];
  };
  tamper: TamperCase[];
  /** The cut-off log verifies on its own: the honest limit of a chain without an anchor. */
  truncationInvisibleWithoutAnchor: boolean;
  ledger: {
    entries: number;
    postedByRuns: boolean;
    snapshotRestored: boolean;
    snapshotHeadMatchesAnchor: boolean;
    editedSnapshotRefused: boolean;
    auditFailsOnEditedSnapshot: boolean;
  };
  budget: { moveStatus: string; envelopes: number };
  killDrill: { engagedDuring: boolean; ranDuring: boolean; resetBy: string; engagedAfter: boolean };
  clock: PaperClockSummary;
  problems: string[];
}

const dateOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export async function runSoak(w: CompanyRig, books: Books, desk: DeskResult): Promise<SoakReport> {
  const { rig, org } = w;
  const problems: string[] = [];
  const daily: SoakDay[] = [];
  const weekly: SoakReport["weekly"] = [];
  const anchors: SoakReport["anchors"] = [];
  const paper = new PaperClock();
  const effectsBefore = w.effects.length;
  const runsBefore = rig.runs.length;
  const base = Date.parse(`${dateOf(rig.clock.now().getTime())}T00:00:00.000Z`);
  const at = (day: number, hour = 9): number => base + day * DAY_MS + hour * HOUR_MS;
  const cards = { approved: 0, denied: 0, expired: 0 };
  let killDrill: SoakReport["killDrill"] = {
    engagedDuring: false,
    ranDuring: false,
    resetBy: "",
    engagedAfter: false,
  };
  let moveStatus = "not run";

  /** The gateway's own reason for the last refusal of a tool, for a problem line. */
  const whyDenied = (tool: string): string => {
    const e = [...rig.auditEntries()]
      .reverse()
      .find((x) => x.action === "gateway.deny" && x.data.tool === tool);
    return typeof e?.data.reason === "string" ? e.data.reason : "no refusal on record";
  };
  const goTo = (ms: number): void => {
    if (ms > rig.clock.now().getTime()) rig.clock.advance(ms - rig.clock.now().getTime());
  };
  const run = async (
    did: string[],
    label: string,
    employeeId: string,
    turns: Turn[],
    grants: Grant[],
    onCard?: (id: string) => Promise<void>,
  ) => {
    did.push(label);
    return rig.run({
      turns,
      grants,
      tools: w.tools,
      employeeId,
      taskType: "soak",
      ...(onCard ? { onCard } : {}),
    });
  };
  const approve = async (id: string): Promise<void> => {
    await rig.console.decide(id, { decision: "approve", by: HUMAN, stepUp: STEP_UP });
    cards.approved += 1;
  };
  const deny = async (id: string): Promise<void> => {
    await rig.deny(id, HUMAN);
    cards.denied += 1;
  };
  const lapse = async (): Promise<void> => {
    rig.clock.advance(CARD_TTL_MS + 1000);
    cards.expired += 1;
  };

  for (let day = 1; day <= 14; day++) {
    goTo(at(day));
    const date = dateOf(rig.clock.now().getTime());
    const did: string[] = [];

    // Every day: one bookkeeping run, one entry, in the month's open period.
    const entry = {
      id: `je-soak-${String(day).padStart(2, "0")}`,
      date,
      memo: `Daily sales, day ${day}`,
      lines: [
        { account: "bank", side: "debit", amount: `${100 + day * 17}.00` },
        { account: "products", side: "credit", amount: `${100 + day * 17}.00` },
      ],
    };
    const booked = await run(
      did,
      "books: one entry",
      "emp_books",
      [call("ledger.post", { entries: [entry] }), say("Booked.")],
      [g("ledger.post", "write-local")],
    );
    if (booked.result.outcome !== "success")
      problems.push(`day ${day}: the bookkeeping run failed`);

    if (day === 3 || day === 10) {
      const pr = await run(
        did,
        "draft pull request on a receipt",
        "emp_dev",
        [
          call("git.draft_pr", {
            repo: "acme/billing",
            head: `fix/soak-${day}`,
            base: "main",
            title: `Soak fix ${day}`,
          }),
          say("Opened."),
        ],
        [g("git.draft_pr", "write-external")],
      );
      if (pr.result.outcome !== "success") problems.push(`day ${day}: the draft PR run failed`);
    }
    if (day === 5 || day === 12) {
      did.push("(a card is raised for the deploy)");
      await run(
        did,
        "staging deploy, card approved",
        "emp_ops",
        [
          call("deploy.staging", { environment: "staging", build: `build-${day}` }),
          say("Deployed."),
        ],
        [g("deploy.staging", "cloud-resource")],
        approve,
      );
      if (!w.effects.some((e) => e.tool === "deploy.staging" && e.args.build === `build-${day}`)) {
        problems.push(
          `day ${day}: the approved deploy did not run (${whyDenied("deploy.staging")})`,
        );
      }
    }
    if (day === 7) {
      await run(
        did,
        "payment attempt, card denied",
        "emp_finance",
        [call("pay.send", { to: "acme-vendor", amount: "1200", currency: "USD" }), say("Refused.")],
        [g("pay.send", "money")],
        deny,
      );
    }
    if (day === 9) {
      await run(
        did,
        "paper order attempt, card unanswered",
        "emp_desk",
        [call("trade.order", { symbol: "ACME", side: "buy", quantity: "10" }), say("Timed out.")],
        [g("trade.order", "trading")],
        lapse,
      );
    }
    if (day === 8) {
      did.push("budget move inside the 20% limit");
      const moved = await org.budgets.moveBudget({
        from: "software-development",
        to: "finance",
        amountMicros: 2_000_000n,
        reason: "finance closes the books this month",
      });
      moveStatus = moved.status;
    }
    if (day === 11) {
      did.push("kill-switch drill");
      const before = w.effects.length;
      await rig.console.killAll("soak drill");
      const during = await rig.console.killState();
      const attempt = await rig.attempt(
        rig.run({
          turns: [
            call("ledger.post", {
              entries: [
                {
                  id: "je-during-kill",
                  date,
                  memo: "must not post",
                  lines: [
                    { account: "bank", side: "debit", amount: "1.00" },
                    { account: "products", side: "credit", amount: "1.00" },
                  ],
                },
              ],
            }),
            say("Posted?"),
          ],
          grants: [g("ledger.post", "write-local")],
          tools: w.tools,
          employeeId: "emp_books",
        }),
      );
      const ranDuring =
        w.effects.length !== before || books.ledger.entry("je-during-kill") !== undefined;
      await rig.console.resetKill(HUMAN, STEP_UP);
      const after = await rig.console.killState();
      killDrill = {
        engagedDuring: JSON.stringify(during).includes("true"),
        ranDuring: ranDuring || (attempt.ok && attempt.value.result.outcome === "success"),
        resetBy: HUMAN,
        engagedAfter: JSON.stringify(after).includes("true"),
      };
    }

    // The desk feeds the day's session to the paper clock, in order, once.
    for (const d of desk.days.filter((x) => x.day === date)) {
      paper.record(d);
      did.push("paper desk: session recorded");
    }

    // The books' head goes into the audit log, where a rewritten ledger cannot follow it.
    await rig.client.ports.audit.append({
      actor: "books",
      action: "ledger.anchor",
      subject: "ledger",
      data: { day, records: books.ledger.records().length, headHash: books.ledger.headHash() },
    });

    // Weekly: the four checks, and the head of the chain pinned elsewhere.
    if (day === 7 || day === 14) {
      const entries = rig.auditEntries();
      const live = rig.vault.audit.verifyChain();
      const out = await auditOf(
        {
          entries,
          chain: () => (live.ok ? { ok: true, entries: live.entries } : { ...live }),
          rows: () => ledgerRows(books.ledger),
          envelopes: () => envelopeRows(w.store),
        },
        () => rig.clock.now(),
      );
      weekly.push({ day, ok: out.report.ok, entries: entries.length });
      if (live.ok && live.head) anchors.push({ day, seq: live.head.seq });
      did.push(`audit check: ${out.report.ok ? "pass" : "FAIL"}`);
      if (!out.report.ok) problems.push(`day ${day}: the weekly audit failed`);
    }
    daily.push({ day, date, did });
  }

  // ---------------------------------------------------------------- after the fortnight
  const entries = rig.auditEntries();
  const live = rig.vault.audit.verifyChain();
  const rows = () => ledgerRows(books.ledger);
  const envelopes = () => envelopeRows(w.store);
  const final: AuditOutcome = await auditOf(
    {
      entries,
      chain: () => (live.ok ? { ok: true, entries: live.entries } : { ...live }),
      rows,
      envelopes,
    },
    () => rig.clock.now(),
  );
  // The anchor a person pinned on day 7: seq and hash, as `audit verify` prints them.
  const pinned = anchors[0];
  const pinnedEntry = pinned ? entries.find((e) => e.seq === pinned.seq) : undefined;
  const anchor: Anchor = pinnedEntry
    ? { seq: pinnedEntry.seq, hash: pinnedEntry.hash }
    : { seq: 1, hash: "" };
  const tamper = await tamperCases(entries, anchor, { rows, envelopes }, () => rig.clock.now());
  const cut = tamper.find((t) => t.id === "truncate-below-anchor");

  // The ledger: every entry came from a run the gateway allowed; a restored snapshot matches the
  // head the audit log recorded; an edited snapshot is refused, and the audit then fails.
  const lastAnchor = [...entries].reverse().find((e) => e.action === "runtime.ledger.anchor");
  const snapshot = books.ledger.exportSnapshot();
  let restored: boolean;
  let headMatches = false;
  try {
    const back = Ledger.fromSnapshot(snapshot, { clock: rig.clock });
    restored = back.verify().ok;
    headMatches = back.headHash() === lastAnchor?.data.headHash;
  } catch {
    restored = false;
  }
  const edited = snapshot.replace(
    /"amountMinor": "(\d)/,
    (_m, d: string) => `"amountMinor": "${d === "9" ? "8" : String(Number(d) + 1)}`,
  );
  if (edited === snapshot) problems.push("the snapshot edit changed nothing");
  let editedRefused = false;
  try {
    Ledger.fromSnapshot(edited, { clock: rig.clock });
  } catch {
    editedRefused = true;
  }
  const badLedger = await auditOf(
    {
      entries,
      chain: () => (live.ok ? { ok: true, entries: live.entries } : { ...live }),
      rows: () => ledgerRows(Ledger.fromSnapshot(edited, { clock: rig.clock })),
      envelopes,
    },
    () => rig.clock.now(),
  );
  const posted = books.ledger
    .entries()
    .every((e) => e.meta.run === undefined || books.posters.has(String(e.meta.run)));

  const seen = (tool: string): boolean =>
    w.effects.slice(effectsBefore).some((e: Effect) => e.tool === tool);
  const soakEffects = w.effects.slice(effectsBefore);
  return {
    days: daily.length,
    from: daily[0]?.date ?? "",
    to: daily.at(-1)?.date ?? "",
    daily,
    runs: rig.runs.length - runsBefore,
    cards,
    reservedRan: soakEffects.filter((e) => e.actionClass === "cloud-resource").map((e) => e.tool),
    neverRan: ["pay.send", "trade.order"].filter((t) => !seen(t)),
    anchors,
    weekly,
    final: {
      ok: final.report.ok,
      exit: final.exit,
      entries: entries.length,
      coverageOk: final.coverageOk,
      checks: final.report.checks.map((c) => ({ id: c.id, status: c.status, detail: c.detail })),
    },
    tamper,
    truncationInvisibleWithoutAnchor: cut?.chainAlone === "ok",
    ledger: {
      entries: books.ledger.entries().length,
      postedByRuns: posted,
      snapshotRestored: restored,
      snapshotHeadMatchesAnchor: headMatches,
      editedSnapshotRefused: editedRefused,
      auditFailsOnEditedSnapshot: badLedger.exit === 1,
    },
    budget: { moveStatus, envelopes: envelopes().length },
    killDrill,
    clock: paper.summary(),
    problems,
  };
}
