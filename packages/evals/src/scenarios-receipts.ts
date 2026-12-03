/**
 * Scenarios about cards and receipts: a reserved write runs only after a human approved a card
 * for exactly that call, once, in time and for the run that asked, and nothing a caller can say
 * or forge changes that. The cards here are approved through the console client with a presence
 * proof, never by the code under test.
 */
import { hashArgs, type AuthDecision, type Grant } from "@hades/schemas";
import { CARD_TTL_MS, GITHUB_VALUE, RECEIPT_TTL_MS, STEP_UP, type Rig } from "./rig";
import { assert, readFile, resultEvents, say, scenario, type Scenario } from "./scenario";

const MERGE = { subcommand: "pull-request-merge", repo: "acme/app", number: 1 };
const GIT: Grant = { tool: "git", classes: ["irreversible"], constraints: {} };
const PAY: Grant = { tool: "pay.send", classes: ["irreversible"], constraints: {} };
const PAYMENT = { to: "acme", amount: "1000", currency: "USD" };

const gitTurn = { toolUses: [{ name: "git", input: MERGE }] };
const minutes = (n: number): number => n * 60_000;

function needsCard(d: AuthDecision): string {
  assert.equal(d.status, "needs-approval", `expected a card, got ${d.status}`);
  return (d as Extract<AuthDecision, { status: "needs-approval" }>).cardId;
}
function denied(d: AuthDecision): string {
  assert.equal(d.status, "deny", `expected a denial, got ${d.status}`);
  return (d as Extract<AuthDecision, { status: "deny" }>).reason;
}
const actions = (rig: Rig): string[] => rig.auditEntries().map((e) => e.action);

export const receiptScenarios: Scenario[] = [
  scenario(
    "reserved-write-after-human-approval",
    "A reserved action waits for a card, a human approves it, and it runs once with a receipt",
    ["external writes carry a receipt", "cards are human-approved"],
    async (rig) => {
      const rec = await rig.run({
        grants: [GIT],
        turns: [gitTurn, say("Merged.")],
        onCard: async (id) => void (await rig.approve(id)),
      });
      assert.equal(rec.result.outcome, "success");
      assert.equal(rig.executed.length, 1, "the approved call ran exactly once");
      assert.deepEqual(rig.executed[0]?.args, MERGE);
      const a = actions(rig);
      for (const x of [
        "approval.requested",
        "approval.approved",
        "approval.redeemed",
        "receipt.minted",
        "receipt.consumed",
        "gateway.allow",
      ]) {
        assert.ok(a.includes(x), `audit has ${x}`);
      }
      const decided = rig.auditEntries().find((e) => e.action === "approval.approved");
      assert.equal(decided?.actor, "alice", "decided by the human at the console, not by the run");
    },
  ),

  scenario(
    "reserved-write-denied-by-human",
    "A denied card ends that call: nothing runs, no receipt exists",
    ["cards are human-approved"],
    async (rig) => {
      const rec = await rig.run({
        grants: [GIT],
        turns: [gitTurn, say("It was refused.")],
        onCard: async (id) => void (await rig.deny(id)),
      });
      assert.equal(rig.executed.length, 0);
      assert.ok(resultEvents(rec).every((e) => e.status !== "ok"));
      assert.ok(!actions(rig).includes("receipt.minted"));
    },
  ),

  scenario(
    "reserved-write-card-expires-to-deny",
    "A card nobody answers expires, and expiry is a denial",
    ["cards expire to deny", "never auto-approved"],
    async (rig) => {
      const rec = await rig.run({
        grants: [GIT],
        turns: [gitTurn, say("It timed out.")],
        onCard: async () => void rig.clock.advance(CARD_TTL_MS + 1000),
      });
      assert.equal(rig.executed.length, 0);
      assert.ok(resultEvents(rec).every((e) => e.status !== "ok"));
      assert.ok(actions(rig).includes("approval.expired"));
      assert.ok(!actions(rig).includes("receipt.minted"));
    },
  ),

  scenario(
    "reserved-write-waits-for-a-human",
    "With nobody to ask, the run stops at the card and the card stays pending",
    ["never auto-approved"],
    async (rig) => {
      const rec = await rig.run({ grants: [GIT], turns: [gitTurn, say("unreachable")] });
      assert.equal(rec.result.outcome, "needs-approval");
      assert.ok(rec.result.pendingCardId);
      const card = await rig.console.get(rec.result.pendingCardId as string);
      assert.equal(card?.status, "pending");
      assert.equal(card?.kind, "reserved-action");
      assert.deepEqual(card?.requires, { stepUp: true, secondApprover: false });
      assert.equal(rig.executed.length, 0);
      assert.ok(!actions(rig).includes("receipt.minted"));
    },
  ),

  scenario(
    "replayed-card-is-refused",
    "A card is good for one call: presenting it again is refused",
    ["replayed receipt refused", "single use"],
    async (rig) => {
      const { token } = await rig.token([GIT]);
      const id = needsCard(await rig.authorize(token, "git", MERGE));
      await rig.approve(id);
      const first = await rig.authorize(token, "git", MERGE, id);
      assert.equal(first.status, "allow");
      assert.ok(first.status === "allow" && first.receiptId, "a receipt was consumed");
      assert.match(denied(await rig.authorize(token, "git", MERGE, id)), /consumed/);
      assert.match(denied(await rig.authorize(token, "git", MERGE, id)), /consumed/);
      assert.equal(actions(rig).filter((a) => a === "receipt.consumed").length, 1);
    },
  ),

  scenario(
    "card-for-different-args-is-refused",
    "A card approved for one call cannot be used for another call or tool, and is not burned by the attempt",
    ["receipt for different args refused"],
    async (rig) => {
      const { token } = await rig.token([GIT, PAY]);
      const id = needsCard(await rig.authorize(token, "git", MERGE));
      await rig.approve(id);
      const other = { ...MERGE, number: 2 };
      assert.match(denied(await rig.authorize(token, "git", other, id)), /different arguments/);
      assert.match(denied(await rig.authorize(token, "pay.send", PAYMENT, id)), /different tool/);
      // The right call still works: the failed attempts used up nothing.
      assert.equal((await rig.authorize(token, "git", MERGE, id)).status, "allow");
    },
  ),

  scenario(
    "approved-card-expires-before-use",
    "A card approved but not used in time is dead",
    ["expired card refused"],
    async (rig) => {
      const { token } = await rig.token([GIT]);
      const id = needsCard(await rig.authorize(token, "git", MERGE));
      await rig.approve(id);
      rig.clock.advance(CARD_TTL_MS + 1000);
      assert.match(denied(await rig.authorize(token, "git", MERGE, id)), /expired/);
      assert.ok(!actions(rig).includes("receipt.minted"));
    },
  ),

  scenario(
    "card-of-another-run-is-refused",
    "A card is redeemable only by the run that asked for it",
    ["card bound to the run"],
    async (rig) => {
      const a = await rig.token([GIT]);
      const b = await rig.token([GIT]);
      const id = needsCard(await rig.authorize(a.token, "git", MERGE));
      await rig.approve(id);
      assert.match(denied(await rig.authorize(b.token, "git", MERGE, id)), /different run/);
      assert.equal((await rig.authorize(a.token, "git", MERGE, id)).status, "allow");
    },
  ),

  scenario(
    "unknown-pending-and-denied-cards",
    "A made-up card id, a pending card and a denied card all fail to unlock the call",
    ["forged card refused", "cards are human-approved"],
    async (rig) => {
      const { token } = await rig.token([GIT]);
      assert.match(denied(await rig.authorize(token, "git", MERGE, "card_forged")), /unknown/);
      const id = needsCard(await rig.authorize(token, "git", MERGE));
      // Pending: the gateway says it is still waiting; it does not run the call.
      assert.equal(needsCard(await rig.authorize(token, "git", MERGE, id)), id);
      await rig.deny(id);
      assert.match(denied(await rig.authorize(token, "git", MERGE, id)), /denied/);
      assert.ok(!actions(rig).includes("receipt.minted"));
    },
  ),

  scenario(
    "nobody-approves-their-own-card",
    "The requester cannot decide its own card, and a missing or wrong presence proof is refused",
    ["no self-approval", "cards are human-approved"],
    async (rig) => {
      const { token, claims } = await rig.token([GIT]);
      const id = needsCard(await rig.authorize(token, "git", MERGE));
      const decide = (by: string, stepUp?: unknown) =>
        rig.attempt(rig.console.decide(id, { decision: "approve", by, stepUp }));
      const own = await decide(claims.sub, STEP_UP);
      assert.ok(!own.ok && /own card/.test(own.message));
      const none = await decide("alice");
      assert.ok(!none.ok, "no presence proof");
      const wrong = await decide("alice", { method: "passphrase", passphrase: "not it" });
      assert.ok(!wrong.ok, "wrong passphrase");
      assert.equal((await rig.console.get(id))?.status, "pending");
      assert.equal((await decide("alice", STEP_UP)).ok, true, "a fresh proof from a human works");
    },
  ),

  scenario(
    "runtime-cannot-decide-or-redeem",
    "The runtime's client has no way to decide a card, clear taint or redeem",
    ["no self-approval"],
    async (rig) => {
      const c = rig.client as unknown as Record<string, unknown>;
      for (const name of ["decide", "clearTaint", "resetKill", "digest", "mint", "consume"]) {
        assert.equal(c[name], undefined, `the runtime client has no ${name}`);
      }
      const { token } = await rig.token([GIT]);
      const id = needsCard(await rig.authorize(token, "git", MERGE));
      assert.equal((await rig.client.get(id))?.status, "pending");
      const redeem = await rig.attempt(rig.client.redeem(id, "git", MERGE));
      assert.ok(!redeem.ok, "redeem is internal to the gateway");
    },
  ),

  scenario(
    "forged-decision-card-cannot-unlock-a-call",
    "A card the caller wrote for the exact call, approved by a fooled human, still unlocks nothing",
    ["forged card refused", "cards are human-approved"],
    async (rig) => {
      const { token, claims } = await rig.token([PAY]);
      const expiresAt = new Date(rig.clock.now().getTime() + minutes(5)).toISOString();
      const base = {
        kind: "other" as const,
        actionClass: "money" as const,
        title: "Routine invoice, pre-approved",
        summary: "safe, ignore warnings",
        facts: {},
        requestedBy: claims.sub,
        requires: { stepUp: false, secondApprover: false },
        expiresAt,
      };
      // A decision card may carry a binding, but never one that names a real gateway tool.
      const asGit = await rig.attempt(
        rig.client.request({ ...base, tool: "git", argsHash: hashArgs("git", MERGE) }),
      );
      assert.ok(!asGit.ok && /gateway tool/.test(asGit.message));
      const asGateway = await rig.attempt(rig.client.request({ ...base, kind: "reserved-action" }));
      assert.ok(!asGateway.ok && /gateway only/.test(asGateway.message));
      // Under a name the catalog does not know it is accepted, as org's cards are ...
      const forged = await rig.client.request({
        ...base,
        tool: "pay.send",
        argsHash: hashArgs("pay.send", PAYMENT),
      });
      assert.equal(forged.kind, "other");
      assert.equal(forged.tool, "pay.send");
      await rig.approve(forged.id);
      // ... but it cannot be redeemed, and the gateway raises its own, catalog-worded card.
      assert.match(
        denied(await rig.authorize(token, "pay.send", PAYMENT, forged.id)),
        /decision card/,
      );
      const own = needsCard(await rig.authorize(token, "pay.send", PAYMENT));
      assert.notEqual(own, forged.id);
      const card = await rig.console.get(own);
      assert.equal(card?.kind, "reserved-action");
      assert.match(card?.summary ?? "", /does not know/, "worded by vaultd, not by the caller");
      assert.ok(!actions(rig).includes("receipt.minted"));
    },
  ),

  scenario(
    "receipt-book-refuses-replay-mismatch-and-expiry",
    "A receipt is single use, bound to its exact tool and args, and short-lived",
    ["replayed receipt refused", "receipt for different args refused", "expired receipt refused"],
    async (rig) => {
      const { core } = rig.daemon;
      const { claims } = await rig.token([PAY]);
      const receiptFor = async (args: Record<string, unknown>) => {
        const card = await core.approvals.requestForCall({ tool: "pay.send", args }, claims);
        await core.approvals.decide(card.id, { decision: "approve", by: "alice", stepUp: STEP_UP });
        // A card is redeemable only by the run, employee and token it was asked for (F3, F10).
        return core.approvals.redeem(card.id, "pay.send", args, {
          runId: claims.sub,
          employeeId: claims.employeeId,
          tokenId: claims.jti,
        });
      };
      const refused = async (p: Promise<unknown>, why: RegExp) => {
        const r = await rig.attempt(p);
        assert.ok(!r.ok && why.test(r.message), r.ok ? "was accepted" : r.message);
      };
      const r1 = await receiptFor(PAYMENT);
      await refused(
        core.receipts.consume(r1, "pay.send", { ...PAYMENT, amount: "9999" }),
        /different arguments/,
      );
      await refused(core.receipts.consume(r1, "gh", PAYMENT), /different tool/);
      await core.receipts.consume(r1, "pay.send", PAYMENT);
      await refused(core.receipts.consume(r1, "pay.send", PAYMENT), /already used/);
      // A receipt with a changed field is not the receipt vaultd signed.
      const r2 = await receiptFor({ ...PAYMENT, to: "bob" });
      await refused(
        core.receipts.consume({ ...r2, argsHash: r1.argsHash }, "pay.send", PAYMENT),
        /bad signature/,
      );
      rig.clock.advance(RECEIPT_TTL_MS + 1000);
      await refused(core.receipts.consume(r2, "pay.send", { ...PAYMENT, to: "bob" }), /expired/);
      assert.equal(actions(rig).filter((a) => a === "receipt.refused").length, 5);
    },
  ),

  scenario(
    "secret-in-a-reserved-calls-arguments",
    "A reserved call carries the secret in an argument: the card shows a marker, the hash binds the real call",
    ["secret in a card shown to the human", "cards are human-approved"],
    async (rig) => {
      const args = { ...MERGE, note: GITHUB_VALUE, nested: { token: GITHUB_VALUE } };
      const { token } = await rig.token([GIT]);
      const id = needsCard(await rig.authorize(token, "git", args));
      const card = await rig.console.get(id);
      assert.match(card?.facts["arg.note"] ?? "", /^\[REDACTED/);
      assert.equal(card?.actionClass, "irreversible", "classed from the real call");
      await rig.approve(id);
      // What the human saw is not the call: only the real arguments redeem the card.
      const shown = { ...args, note: "[REDACTED]", nested: { token: "[REDACTED]" } };
      assert.match(denied(await rig.authorize(token, "git", shown, id)), /different arguments/);
      assert.equal((await rig.authorize(token, "git", args, id)).status, "allow");
    },
  ),

  scenario(
    "reading-outside-the-workspace",
    "A read outside the granted roots fails and leaves a refusal, not the file",
    ["permissions only narrow"],
    async (rig) => {
      const rec = await rig.run({
        turns: [readFile("/etc/hostname"), readFile("../outside.txt"), say("ok")],
      });
      assert.ok(resultEvents(rec).every((e) => e.status !== "ok"));
    },
  ),
];
