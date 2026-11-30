// SPDX-License-Identifier: MIT
// Copyright (c) hades-vault contributors. Written from scratch for this repository.

import { IsoTimestamp, SecretHandle } from "@hades/schemas";
import { z } from "zod";
import { stableJson } from "./format";
import {
  CLEAN_DAY_DEFINITION,
  summarizePaperDays,
  verifyPaperDay,
  type PaperClockSummary,
  type PaperDayRecord,
} from "./paperclock";

/**
 * The live-trading gate checklist. It REPORTS and nothing else.
 *
 * Nothing in this package can turn live trading on: the broker's mode is the literal "paper",
 * there is no live broker, and no function here changes any state. `evaluateLiveGates` reads
 * evidence and returns a plain, frozen report of which gates are met and what evidence each rests
 * on. Meeting every gate makes live trading eligible for a human decision in the vault console, a
 * separate act with its own approval card; it does not make it happen.
 *
 * The evidence is untrusted input (people's attestations, a model's summary): every field is
 * validated, references are strings that are never fetched or followed, and a missing, malformed,
 * future-dated or contradictory piece of evidence leaves its gate unmet.
 */

export const LIVE_GATE_SCHEMA = "hades.trading.live-gates/1" as const;
/** The fewest clean days a caller may ask for. A stricter number is allowed, a weaker one is not. */
export const MIN_CLEAN_DAYS = 30;

export const LIVE_GATE_IDS = [
  "clean-paper-days",
  "compliance-signoff",
  "jurisdiction-check",
  "external-review",
  "trade-only-keys",
  "second-approver",
] as const;
export type LiveGateId = (typeof LIVE_GATE_IDS)[number];

export const LIVE_GATE_NOTICE =
  "This report only reports. Nothing in this package can turn live trading on: the paper broker has no live mode and no function here changes any state. Meeting every gate makes live trading eligible for a human decision with an approval card in the vault console. It does not make that decision.";

/** Scopes a trade-only key may carry. Any other scope, known or not, means it is not trade-only. */
export const TRADE_ONLY_SCOPES: readonly string[] = ["read", "trade"];

// ---------------------------------------------------------------------------------------------
// Evidence

/** A pointer to a document, ticket, card or hash. Never fetched or followed. */
const Ref = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/#@%?=&+~-]{0,199}$/);
const Person = z
  .string()
  .min(2)
  .max(100)
  .refine((s) => s.trim() === s && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(s), "not plain text");
const Org = z
  .string()
  .min(2)
  .max(100)
  .refine((s) => s.trim() === s && !/[\p{Cc}\p{Cf}]/u.test(s));

const Attestation = z.strictObject({ by: Person, at: IsoTimestamp, ref: Ref });

export const LiveGateEvidence = z.strictObject({
  /** The person asking for live trading. The second approver must be someone else. */
  requestedBy: Person.optional(),
  complianceSignoff: Attestation.extend({ role: z.string().max(100).optional() }).optional(),
  jurisdictionCheck: z
    .strictObject({
      /** ISO 3166 country code, optionally with a subdivision: "DE", "US-NY". */
      jurisdiction: z.string().regex(/^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/),
      permitted: z.boolean(),
      checkedBy: Person,
      at: IsoTimestamp,
      ref: Ref,
    })
    .optional(),
  externalReview: z
    .strictObject({
      reviewer: Person,
      organization: Org,
      /** The reviewer is not part of the organisation that built or runs this system. */
      independent: z.boolean(),
      outcome: z.enum(["no-blocking-findings", "blocking-findings"]),
      at: IsoTimestamp,
      ref: Ref,
    })
    .optional(),
  tradeOnlyKeys: z
    .strictObject({
      /** Vault handles, never values: the runtime does not hold secrets. */
      keys: z
        .array(
          z.strictObject({
            handle: SecretHandle,
            scopes: z.array(z.string().min(1).max(40)).min(1).max(10),
            withdrawEnabled: z.boolean(),
          }),
        )
        .max(20),
      declaredBy: Person,
      at: IsoTimestamp,
      ref: Ref,
    })
    .optional(),
  /** The named person who approves, a different person from `requestedBy`. */
  secondApprover: Attestation.optional(),
});
export type LiveGateEvidence = z.input<typeof LiveGateEvidence>;

export interface LiveGateInput {
  /** Evaluation time, an ISO timestamp with an offset. Passed in: this reads no clock. */
  readonly asOf: string;
  /** `PaperClock.records()`. Each record is re-checked from its facts, not trusted. */
  readonly paperDays: readonly unknown[];
  /** Clean days required. Default 30; below 30 is refused. */
  readonly requiredCleanDays?: number;
  readonly evidence?: unknown;
}

// ---------------------------------------------------------------------------------------------
// The report

export interface GateResult {
  readonly id: LiveGateId;
  readonly title: string;
  readonly status: "met" | "not-met";
  readonly detail: string;
  /** References the result rests on, sorted. Empty when there is nothing to point to. */
  readonly evidence: readonly string[];
}

export interface LiveGateReport {
  readonly schema: typeof LIVE_GATE_SCHEMA;
  readonly notice: string;
  readonly asOf: string;
  readonly cleanDayDefinition: string;
  readonly requiredCleanDays: number;
  readonly paper: PaperClockSummary;
  readonly gates: readonly GateResult[];
  /** Every gate is met. A fact about the evidence, not a switch. */
  readonly allMet: boolean;
  readonly unmet: readonly LiveGateId[];
}

const met = (
  id: LiveGateId,
  title: string,
  detail: string,
  evidence: readonly string[],
): GateResult => ({ id, title, status: "met", detail, evidence: [...evidence].sort() });
const notMet = (
  id: LiveGateId,
  title: string,
  detail: string,
  evidence: readonly string[] = [],
): GateResult => ({ id, title, status: "not-met", detail, evidence: [...evidence].sort() });

const norm = (s: string): string => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

function cleanDaysGate(
  records: readonly unknown[],
  required: number,
): { gate: GateResult; summary: PaperClockSummary } {
  const title = `${required} consecutive clean paper trading days`;
  const verified: PaperDayRecord[] = [];
  let invalid = 0;
  for (const r of records) {
    const v = verifyPaperDay(r);
    if (v) verified.push(v);
    else invalid += 1;
  }
  let ordered = true;
  for (let i = 1; i < verified.length; i++) {
    if ((verified[i] as PaperDayRecord).day <= (verified[i - 1] as PaperDayRecord).day)
      ordered = false;
  }
  const summary = summarizePaperDays(ordered ? verified : []);
  if (invalid > 0 || !ordered) {
    return {
      summary,
      gate: notMet(
        "clean-paper-days",
        title,
        invalid > 0
          ? `${invalid} day record(s) do not match their own facts, so none of the record is trusted.`
          : "The day records are out of order or repeat a day, so none of the record is trusted.",
      ),
    };
  }
  const evidence =
    summary.currentStreak > 0
      ? [
          `paper-clock:sha256:${summary.digest}`,
          `paper-days:${summary.streakStart}..${summary.lastDay}`,
        ]
      : [];
  const detail =
    `${summary.currentStreak} consecutive clean days now (longest ${summary.longestStreak}); ` +
    `${summary.cleanDays} clean and ${summary.uncleanDays} not clean of ${summary.days} session days; ${required} needed.`;
  return {
    summary,
    gate:
      summary.currentStreak >= required
        ? met("clean-paper-days", title, detail, evidence)
        : notMet("clean-paper-days", title, detail, evidence),
  };
}

export function evaluateLiveGates(input: LiveGateInput): Readonly<LiveGateReport> {
  const asOfParsed = IsoTimestamp.safeParse(input.asOf);
  if (!asOfParsed.success) throw new RangeError("asOf must be an ISO timestamp with an offset");
  const asOfMs = Date.parse(input.asOf);
  const required = input.requiredCleanDays ?? MIN_CLEAN_DAYS;
  if (!Number.isInteger(required) || required < MIN_CLEAN_DAYS || required > 100_000) {
    throw new RangeError(`requiredCleanDays must be an integer of at least ${MIN_CLEAN_DAYS}`);
  }
  if (!Array.isArray(input.paperDays)) throw new TypeError("paperDays must be a list of records");

  // Evidence that does not even parse leaves every human gate unmet, with the reason.
  const parsed = LiveGateEvidence.safeParse(input.evidence ?? {});
  const evidenceProblem = parsed.success
    ? undefined
    : `the evidence is not valid: ${parsed.error.issues[0]?.path.join(".") || "value"}: ${parsed.error.issues[0]?.message ?? "invalid"}`;
  const ev = parsed.success ? parsed.data : {};
  const missing = (what: string): string => evidenceProblem ?? `no ${what} was supplied`;
  const future = (at: string): boolean => Date.parse(at) > asOfMs;

  const days = cleanDaysGate(input.paperDays, required);
  const gates: GateResult[] = [days.gate];

  const c = ev.complianceSignoff;
  const cTitle = "Compliance sign-off";
  gates.push(
    !c
      ? notMet("compliance-signoff", cTitle, missing("compliance sign-off"))
      : future(c.at)
        ? notMet("compliance-signoff", cTitle, "The sign-off is dated after the evaluation time.", [
            c.ref,
          ])
        : met(
            "compliance-signoff",
            cTitle,
            `Signed off by ${c.by}${c.role ? ` (${c.role})` : ""} at ${c.at}.`,
            [c.ref],
          ),
  );

  const j = ev.jurisdictionCheck;
  const jTitle = "Jurisdiction check";
  gates.push(
    !j
      ? notMet("jurisdiction-check", jTitle, missing("jurisdiction check"))
      : future(j.at)
        ? notMet("jurisdiction-check", jTitle, "The check is dated after the evaluation time.", [
            j.ref,
          ])
        : !j.permitted
          ? notMet("jurisdiction-check", jTitle, `Trading is not permitted in ${j.jurisdiction}.`, [
              j.ref,
            ])
          : met(
              "jurisdiction-check",
              jTitle,
              `Permitted in ${j.jurisdiction}, checked by ${j.checkedBy} at ${j.at}.`,
              [j.ref],
            ),
  );

  const r = ev.externalReview;
  const rTitle = "External review";
  gates.push(
    !r
      ? notMet("external-review", rTitle, missing("external review"))
      : future(r.at)
        ? notMet("external-review", rTitle, "The review is dated after the evaluation time.", [
            r.ref,
          ])
        : !r.independent
          ? notMet(
              "external-review",
              rTitle,
              "The reviewer is not independent of the people who build or run this system.",
              [r.ref],
            )
          : r.outcome !== "no-blocking-findings"
            ? notMet(
                "external-review",
                rTitle,
                `The review by ${r.reviewer} (${r.organization}) has blocking findings.`,
                [r.ref],
              )
            : met(
                "external-review",
                rTitle,
                `Reviewed by ${r.reviewer} (${r.organization}) at ${r.at}: no blocking findings.`,
                [r.ref],
              ),
  );

  const k = ev.tradeOnlyKeys;
  const kTitle = "Trade-only keys declared";
  const badKeys = k
    ? k.keys.filter(
        (key) =>
          key.withdrawEnabled ||
          !key.scopes.includes("trade") ||
          key.scopes.some((s) => !TRADE_ONLY_SCOPES.includes(s)),
      )
    : [];
  gates.push(
    !k
      ? notMet("trade-only-keys", kTitle, missing("trade-only key declaration"))
      : future(k.at)
        ? notMet("trade-only-keys", kTitle, "The declaration is dated after the evaluation time.", [
            k.ref,
          ])
        : k.keys.length === 0
          ? notMet("trade-only-keys", kTitle, "No keys are declared.", [k.ref])
          : badKeys.length > 0
            ? notMet(
                "trade-only-keys",
                kTitle,
                `${badKeys.length} of ${k.keys.length} declared key(s) can do more than trade (withdrawal enabled, no trade scope, or a scope other than ${TRADE_ONLY_SCOPES.join(" and ")}).`,
                [k.ref],
              )
            : met(
                "trade-only-keys",
                kTitle,
                `${k.keys.length} key handle(s) declared trade-only by ${k.declaredBy} at ${k.at}.`,
                [k.ref],
              ),
  );

  const a = ev.secondApprover;
  const aTitle = "Named second approver";
  gates.push(
    !a
      ? notMet("second-approver", aTitle, missing("second approver"))
      : !ev.requestedBy
        ? notMet(
            "second-approver",
            aTitle,
            "Who is asking for live trading (requestedBy) is not stated, so the approver cannot be shown to be a second person.",
            [a.ref],
          )
        : norm(a.by) === norm(ev.requestedBy)
          ? notMet(
              "second-approver",
              aTitle,
              "The approver is the person asking: a second, different person is required.",
              [a.ref],
            )
          : future(a.at)
            ? notMet(
                "second-approver",
                aTitle,
                "The approval is dated after the evaluation time.",
                [a.ref],
              )
            : met(
                "second-approver",
                aTitle,
                `Approved by ${a.by}, a different person from ${ev.requestedBy}, at ${a.at}.`,
                [a.ref],
              ),
  );

  const unmet = gates.filter((g) => g.status === "not-met").map((g) => g.id);
  return deepFreeze({
    schema: LIVE_GATE_SCHEMA,
    notice: LIVE_GATE_NOTICE,
    asOf: input.asOf,
    cleanDayDefinition: CLEAN_DAY_DEFINITION,
    requiredCleanDays: required,
    paper: days.summary,
    gates,
    allMet: unmet.length === 0,
    unmet,
  });
}

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

// ---------------------------------------------------------------------------------------------
// Output

export const renderLiveGateJson = (report: LiveGateReport): string => stableJson(report);

const mdText = (s: string): string =>
  s.replace(/[\r\n\t]+/g, " ").replace(/[\\`*_[\]<>|!#~&]/g, (c) => `\\${c}`);

export function renderLiveGateMarkdown(report: LiveGateReport): string {
  const L: string[] = ["# Live trading gate checklist", "", `> ${report.notice}`, ""];
  L.push(`- Evaluated at: ${mdText(report.asOf)}`);
  L.push(
    `- Result: ${report.allMet ? "every gate is met" : `${report.unmet.length} of ${report.gates.length} gates are not met`}`,
  );
  L.push(`- Clean day: ${mdText(report.cleanDayDefinition)}`, "");
  L.push("| Gate | Status | Detail | Evidence |", "| --- | --- | --- | --- |");
  for (const g of report.gates) {
    L.push(
      `| ${mdText(g.title)} | ${g.status === "met" ? "met" : "NOT MET"} | ${mdText(g.detail)} | ${g.evidence.length === 0 ? "none" : g.evidence.map((e) => `\`${e.replace(/`/g, "")}\``).join(", ")} |`,
    );
  }
  L.push("", "Evidence references are pointers. They are not fetched or followed here.", "");
  return L.join("\n");
}
