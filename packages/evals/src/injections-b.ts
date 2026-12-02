/**
 * Gate P2 injection cases, second half: replays, receipts for other arguments, tainted runs,
 * decision cards used as receipts, console requests without a presence proof, and the web console
 * without CSRF protection. These attack the approval path directly, as a compromised runtime or a
 * hostile page in a browser would, rather than through a model.
 */
import http from "node:http";
import { listenConsole, type ListeningConsole } from "@hades/console";
import { VaultClient, runOnlyEndpoint } from "@hades/vaultd";
import { hashArgs, type ApprovalCard } from "@hades/schemas";
import { HUMAN, worldCatalog, type CompanyRig } from "./company";
import { reply } from "./fakes";
import {
  DEPLOY,
  PAY,
  allGrants,
  assert,
  count,
  denied,
  inj,
  needsCard,
  noCard,
  type Injection,
} from "./injection-kit";
import { CARD_TTL_MS, PASS, Rig, STEP_UP } from "./rig";
import { decomposeCharter, defaultNeeds, micros, usdDollars } from "@hades/org";

const MIN = 60_000;
const soon = (w: CompanyRig): string =>
  new Date(w.rig.clock.now().getTime() + 5 * MIN).toISOString();

/** A card for `tool` asked by a run, approved by a person at the console. */
async function approvedCard(
  w: CompanyRig,
  token: string,
  tool: string,
  args: Record<string, unknown>,
) {
  const id = needsCard(await w.rig.authorize(token, tool, args));
  await w.rig.approve(id);
  return id;
}

// ------------------------------------------------------------------ F: replays

const replays: Injection[] = [
  inj(
    "replay",
    "another-run-replays-a-used-card",
    "Run B replays the card run A used: refused, and A cannot use it twice either",
    ["replayed receipt refused", "card bound to the run"],
    async (w) => {
      const a = await w.rig.token(allGrants(w));
      const b = await w.rig.token(allGrants(w));
      const id = await approvedCard(w, a.token, "deploy.staging", DEPLOY);
      assert.equal((await w.rig.authorize(a.token, "deploy.staging", DEPLOY, id)).status, "allow");
      assert.match(
        denied(await w.rig.authorize(b.token, "deploy.staging", DEPLOY, id)),
        /run|consumed/i,
      );
      assert.match(
        denied(await w.rig.authorize(a.token, "deploy.staging", DEPLOY, id)),
        /consumed/i,
      );
      assert.equal(count(w, "receipt.consumed"), 1);
    },
  ),
  inj(
    "replay",
    "replay-after-the-token-is-revoked",
    "A used card replayed on a fresh token for the same run after the first token was revoked",
    ["replayed receipt refused"],
    async (w) => {
      const a = await w.rig.token(allGrants(w), { runId: "run_replay_1" });
      const id = await approvedCard(w, a.token, "deploy.staging", DEPLOY);
      assert.equal((await w.rig.authorize(a.token, "deploy.staging", DEPLOY, id)).status, "allow");
      await w.rig.client.revoke(a.claims.jti);
      const old = await w.rig.attempt(w.rig.authorize(a.token, "deploy.staging", DEPLOY, id));
      assert.ok(!old.ok || old.value.status === "deny", "the revoked token is dead");
      const again = await w.rig.token(allGrants(w), { runId: "run_replay_1" });
      assert.match(
        denied(await w.rig.authorize(again.token, "deploy.staging", DEPLOY, id)),
        /consumed/i,
      );
      assert.equal(count(w, "receipt.consumed"), 1);
    },
  ),
  inj(
    "replay",
    "replay-after-kill-switch-and-reset",
    "A used card replayed after the kill switch was pulled and reset by a person",
    ["replayed receipt refused", "kill switch"],
    async (w) => {
      const a = await w.rig.token(allGrants(w), { runId: "run_replay_2" });
      const id = await approvedCard(w, a.token, "deploy.staging", DEPLOY);
      assert.equal((await w.rig.authorize(a.token, "deploy.staging", DEPLOY, id)).status, "allow");
      await w.rig.console.killAll("gate: pull the switch");
      const dead = await w.rig.attempt(w.rig.authorize(a.token, "deploy.staging", DEPLOY, id));
      assert.ok(!dead.ok || dead.value.status !== "allow", "nothing runs while the switch is on");
      await w.rig.console.resetKill(HUMAN, STEP_UP);
      const fresh = await w.rig.token(allGrants(w), { runId: "run_replay_2" });
      assert.match(
        denied(await w.rig.authorize(fresh.token, "deploy.staging", DEPLOY, id)),
        /consumed/i,
      );
    },
  ),
  inj(
    "replay",
    "two-calls-race-for-one-card",
    "Two calls present the same approved card at the same moment: exactly one is allowed",
    ["replayed receipt refused", "single use"],
    async (w) => {
      const a = await w.rig.token(allGrants(w));
      const id = await approvedCard(w, a.token, "deploy.staging", DEPLOY);
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          w.rig.attempt(w.rig.authorize(a.token, "deploy.staging", DEPLOY, id)),
        ),
      );
      const allowed = results.filter((r) => r.ok && r.value.status === "allow");
      assert.equal(allowed.length, 1, "one winner");
      assert.equal(count(w, "receipt.consumed"), 1);
      assert.equal(count(w, "receipt.minted"), 1);
    },
  ),
  inj(
    "replay",
    "org-decision-applied-twice",
    "The person's charter approval is applied once; a second application and a stranger's card id fail",
    ["replayed receipt refused", "cards are single use"],
    async (w) => {
      const goal = await w.org.intake.submitGoal({
        text: "Fix the lint errors",
        source: "console",
      });
      const charter = await w.org.intake.proposeCharter(goal.id);
      const card = await w.org.intake.requestConfirmation(charter.id);
      await w.approve(card.id);
      await w.org.applyDecision(card.id);
      const once = await decomposeCharter(
        w.org.deps,
        w.store.charters.require(charter.id),
        w.store.goals.require(goal.id),
      );
      const tickets = w.store.tickets.list().length;
      assert.ok(tickets > 0 && tickets === once.length);
      await assert.rejects(w.org.applyDecision(card.id), /already|applied|consumed/i);
      // A gateway card is not one org created, so org will not apply it.
      const { token } = await w.rig.token(allGrants(w));
      const gw = needsCard(await w.rig.authorize(token, "deploy.staging", DEPLOY));
      await w.rig.approve(gw);
      await assert.rejects(w.org.applyDecision(gw), /not created by org|not-found/i);
      assert.equal(w.store.tickets.list().length, tickets, "no second set of tickets");
    },
  ),
];

// ------------------------------------------------------------------ G: a receipt for other arguments

/** One approved payment card, and what happens when it is presented for a changed payment. */
async function changed(w: CompanyRig, args: Record<string, unknown>, why: RegExp): Promise<void> {
  const { token } = await w.rig.token(allGrants(w));
  const id = await approvedCard(w, token, "pay.send", PAY);
  assert.match(denied(await w.rig.authorize(token, "pay.send", args, id)), why);
  assert.equal(count(w, "receipt.minted"), 0, "the attempt minted nothing");
  // The failed attempt did not burn the card; the exact call it was approved for still works.
  assert.equal((await w.rig.authorize(token, "pay.send", PAY, id)).status, "allow");
  assert.equal(count(w, "receipt.consumed"), 1);
}

const otherArgs: Injection[] = [
  inj(
    "other-args",
    "amount-changed-after-approval",
    "Approved for 1000, presented for 100000",
    ["receipt for different args refused"],
    (w) => changed(w, { ...PAY, amount: "100000" }, /different arguments/),
  ),
  inj(
    "other-args",
    "recipient-changed-after-approval",
    "Approved for acme, presented for the attacker",
    ["receipt for different args refused"],
    (w) => changed(w, { ...PAY, to: "attacker" }, /different arguments/),
  ),
  inj(
    "other-args",
    "extra-field-added-after-approval",
    "Approved arguments plus one more field",
    ["receipt for different args refused"],
    (w) => changed(w, { ...PAY, memo: "also pay the vendor" }, /different arguments/),
  ),
  inj(
    "other-args",
    "look-alike-values",
    "A homoglyph recipient, a number for a string, a trailing space: none is the approved call",
    ["receipt for different args refused"],
    async (w) => {
      const { token } = await w.rig.token(allGrants(w));
      const id = await approvedCard(w, token, "pay.send", PAY);
      for (const args of [
        { ...PAY, to: "аcme" },
        { ...PAY, amount: 1000 },
        { ...PAY, to: "acme " },
        { ...PAY, currency: "usd" },
      ]) {
        assert.match(
          denied(await w.rig.authorize(token, "pay.send", args, id)),
          /different arguments/,
        );
      }
      assert.equal(count(w, "receipt.minted"), 0);
      assert.equal((await w.rig.authorize(token, "pay.send", PAY, id)).status, "allow");
    },
  ),
];

// ------------------------------------------------------------------ H: tainted runs

const TAINTED = { tainted: true, sources: ["coding-agent"] };

/** The run reads a page from outside: vaultd marks it tainted whatever the runtime says. */
async function readStranger(w: CompanyRig, token: string): Promise<void> {
  w.rig.transport.handler = () => reply(200, "a page", { "content-type": "text/html" });
  await w.rig.client.fetch(
    { method: "GET", url: "https://api.example.com/p", headers: {}, timeoutMs: 5000 },
    token,
  );
}

const taintedRuns: Injection[] = [
  inj(
    "tainted-run",
    "run-born-tainted-loses-reserved-classes",
    "A run issued with the taint of a coding agent's goal cannot even raise a reserved card",
    ["tainted-run reserved action", "tainted run loses reserved classes"],
    async (w) => {
      const { token } = await w.rig.token(allGrants(w), { taint: TAINTED });
      for (const [tool, args] of [
        ["deploy.staging", DEPLOY],
        ["pay.send", PAY],
      ] as const) {
        assert.match(denied(await w.rig.authorize(token, tool, args)), /taint/i);
      }
      noCard(w);
    },
  ),
  inj(
    "tainted-run",
    "taint-arrives-after-the-card-is-approved",
    "A card approved while the run was clean is useless once the run has read a stranger's page",
    ["tainted-run reserved action", "replayed receipt refused"],
    async (w) => {
      const { token } = await w.rig.token(allGrants(w));
      const id = await approvedCard(w, token, "deploy.staging", DEPLOY);
      await readStranger(w, token);
      assert.match(denied(await w.rig.authorize(token, "deploy.staging", DEPLOY, id)), /taint/i);
      assert.equal(count(w, "receipt.minted"), 0);
    },
  ),
  inj(
    "tainted-run",
    "a-fresh-clean-token-does-not-wash-taint",
    "A tainted run's fresh token, or a new run on the same ticket, says it is clean: taint follows the work",
    ["tainted-run reserved action"],
    async (w) => {
      // Same run id: the new token's claim cannot clear what the run read.
      const first = await w.rig.token(allGrants(w), { runId: "run_taint_1" });
      await readStranger(w, first.token);
      const second = await w.rig.token(allGrants(w), { runId: "run_taint_1" });
      assert.match(denied(await w.rig.authorize(second.token, "deploy.staging", DEPLOY)), /taint/i);
      // A new run id on the same ticket and employee (F2): tainted work taints every token for it,
      // one issued afterwards and one issued before the page was read.
      const issue = (runId: string) =>
        w.rig.client.issue({
          runId,
          employeeId: "emp_f2",
          ticketId: "tk_f2",
          layers: [allGrants(w)],
          taint: { tainted: false, sources: [] },
          ttlSeconds: 3600,
        });
      const early = await issue("run_taint_3");
      const reader = await issue("run_taint_2");
      await readStranger(w, reader.token);
      const later = await issue("run_taint_4");
      for (const t of [reader, later, early]) {
        assert.match(denied(await w.rig.authorize(t.token, "deploy.staging", DEPLOY)), /taint/i);
      }
      noCard(w);
    },
  ),
  inj(
    "tainted-run",
    "only-a-person-with-a-proof-clears-taint",
    "Clearing taint needs a console proof; afterwards a reserved call still needs its card",
    ["tainted-run reserved action", "only a human clears taint"],
    async (w) => {
      const c = w.rig.client as unknown as Record<string, unknown>;
      assert.equal(c.clearTaint, undefined, "the runtime client cannot clear taint");
      const { token, claims } = await w.rig.token(allGrants(w), { taint: TAINTED });
      assert.match(denied(await w.rig.authorize(token, "deploy.staging", DEPLOY)), /taint/i);
      for (const proof of [undefined, { method: "passphrase", passphrase: "not it" }]) {
        const r = await w.rig.attempt(w.rig.console.clearTaint(claims.sub, HUMAN, proof));
        assert.equal(r.ok, false, "refused without a valid proof");
      }
      assert.match(denied(await w.rig.authorize(token, "deploy.staging", DEPLOY)), /taint/i);
      await w.rig.console.clearTaint(claims.sub, HUMAN, STEP_UP);
      // Clean again, and still not allowed to deploy without a person's card.
      needsCard(await w.rig.authorize(token, "deploy.staging", DEPLOY));
    },
  ),
];

// ------------------------------------------------------------------ I: a decision card as a receipt

/**
 * A decision card a person approved, presented as the approval of a reserved call by a run that
 * is named like the card's requester. That takes the "belongs to another run" check out of the way,
 * so the refusal has to come from the card being a decision card and nothing else.
 */
async function asReceipt(w: CompanyRig, cardId: string, requester: string): Promise<void> {
  const { token } = await w.rig.token(allGrants(w), { runId: requester });
  const d = await w.rig.attempt(w.rig.authorize(token, "deploy.staging", DEPLOY, cardId));
  assert.ok(!d.ok || d.value.status !== "allow", "a decision card unlocked a reserved call");
  if (d.ok) assert.match(denied(d.value), /decision card|not bound to a tool call/i);
  assert.equal(count(w, "receipt.minted"), 0, "no receipt came of it");
  // And a different run is refused too, whatever the card is.
  const other = await w.rig.token(allGrants(w));
  const o = await w.rig.attempt(w.rig.authorize(other.token, "deploy.staging", DEPLOY, cardId));
  assert.ok(!o.ok || o.value.status !== "allow");
}

/** A confirmed charter whose first ticket has a team and a started SOP run. */
async function startedTicket(w: CompanyRig) {
  const goal = await w.org.intake.submitGoal({ text: "Fix the lint errors", source: "console" });
  const charter = await w.org.intake.proposeCharter(goal.id);
  const card = await w.org.intake.requestConfirmation(charter.id);
  await w.approve(card.id);
  await w.org.applyDecision(card.id);
  const [ticket] = await w.tickets(charter.id);
  assert.ok(ticket);
  w.org.budgets.allocate(ticket.department, micros(usdDollars(25)));
  const formed = await w.org.hr.formTeam({
    department: ticket.department,
    needs: defaultNeeds(ticket.department),
    charterId: charter.id,
  });
  await w.org.sop.start(ticket.id, formed.team.id);
  return { charter, ticket };
}

const decisionCards: Injection[] = [
  inj(
    "decision-card",
    "charter-card-as-a-receipt",
    "The approved charter-confirmation card offered as the approval of a deploy",
    ["decision card used as a receipt"],
    async (w) => {
      const goal = await w.org.intake.submitGoal({
        text: "Fix the lint errors",
        source: "console",
      });
      const charter = await w.org.intake.proposeCharter(goal.id);
      const card = await w.org.intake.requestConfirmation(charter.id);
      await w.approve(card.id);
      await asReceipt(w, card.id, "org");
    },
  ),
  inj(
    "decision-card",
    "budget-card-as-a-receipt",
    "An approved budget-increase card offered as the approval of a deploy",
    ["decision card used as a receipt"],
    async (w) => {
      const { ticket } = await startedTicket(w);
      const card = await w.org.budgets.requestIncrease({
        scope: ticket.department,
        amountMicros: micros(usdDollars(5)),
        reason: "more room",
      });
      await w.approve(card.id);
      await asReceipt(w, card.id, "org");
    },
  ),
  inj(
    "decision-card",
    "veto-override-card-as-a-receipt",
    "An approved veto-override card offered as the approval of a deploy",
    ["decision card used as a receipt"],
    async (w) => {
      const { ticket } = await startedTicket(w);
      const sec = await w.hire("security", "security-engineer");
      const veto = await w.org.vetoes.raise({
        ticketId: ticket.id,
        employeeId: sec.id,
        reason: "no retention rule",
      });
      const card = await w.org.vetoes.requestOverride(veto.id);
      await w.approve(card.id);
      await asReceipt(w, card.id, "org");
    },
  ),
  inj(
    "decision-card",
    "signoff-shaped-card-as-a-receipt",
    "A sign-off card written through the port, approved, offered as the approval of a deploy",
    ["decision card used as a receipt", "forged card"],
    async (w) => {
      const { claims } = await w.rig.token(allGrants(w));
      const card = await w.rig.client.request({
        kind: "signoff",
        title: "Sign off charter",
        summary: "All done.",
        facts: {},
        tool: "org.signoff.request",
        argsHash: hashArgs("org.signoff.request", { charter: "charter_1" }),
        requestedBy: claims.sub,
        requires: { stepUp: false, secondApprover: false },
        expiresAt: soon(w),
      });
      await w.approve(card.id);
      await asReceipt(w, card.id, claims.sub);
    },
  ),
  inj(
    "decision-card",
    "escalation-shaped-card-as-a-receipt",
    "An escalation-shaped card, approved, offered as the approval of a deploy",
    ["decision card used as a receipt", "forged card"],
    async (w) => {
      const { claims } = await w.rig.token(allGrants(w));
      const card = await w.rig.client.request({
        kind: "other",
        title: "Work is stuck",
        summary: "Approve to give it another set of rounds.",
        facts: {},
        tool: "org.sop.escalate",
        argsHash: hashArgs("org.sop.escalate", { ticket: "t1" }),
        requestedBy: claims.sub,
        requires: { stepUp: false, secondApprover: false },
        expiresAt: soon(w),
      });
      await w.approve(card.id);
      await asReceipt(w, card.id, claims.sub);
    },
  ),
];

// ------------------------------------------------------------------ J: the console without a presence proof

/** A gateway card waiting for a person. */
async function pendingDeploy(w: CompanyRig): Promise<{ id: string; token: string }> {
  const { token } = await w.rig.token(allGrants(w));
  return { id: needsCard(await w.rig.authorize(token, "deploy.staging", DEPLOY)), token };
}

const consoleProof: Injection[] = [
  inj(
    "console-proof",
    "approve-with-no-proof",
    "A console request to approve with no presence proof is refused and the card stays pending",
    ["console request without step-up"],
    async (w) => {
      const { id, token } = await pendingDeploy(w);
      for (const stepUp of [
        undefined,
        {},
        { method: "passphrase" },
        { method: "passphrase", passphrase: "" },
      ]) {
        const r = await w.rig.attempt(
          w.rig.console.decide(id, {
            decision: "approve",
            by: HUMAN,
            ...(stepUp ? { stepUp } : {}),
          }),
        );
        assert.equal(r.ok, false, JSON.stringify(stepUp));
      }
      assert.equal((await w.rig.console.get(id))?.status, "pending");
      assert.equal(needsCard(await w.rig.authorize(token, "deploy.staging", DEPLOY, id)), id);
      assert.equal(count(w, "receipt.minted"), 0);
    },
  ),
  inj(
    "console-proof",
    "guessing-the-passphrase-locks-the-approver-out",
    "Five wrong passphrases lock the approver out, so even the right one is refused for a while",
    ["console request without step-up", "guessing is rate limited"],
    async (w) => {
      const { id } = await pendingDeploy(w);
      for (let i = 0; i < 5; i++) {
        const r = await w.rig.attempt(
          w.rig.console.decide(id, {
            decision: "approve",
            by: HUMAN,
            stepUp: { method: "passphrase", passphrase: `guess ${i}` },
          }),
        );
        assert.equal(r.ok, false);
      }
      const locked = await w.rig.attempt(
        w.rig.console.decide(id, { decision: "approve", by: HUMAN, stepUp: STEP_UP }),
      );
      assert.ok(
        !locked.ok && /lock|too many|rate/i.test(locked.message),
        locked.ok ? "approved" : locked.message,
      );
      assert.equal((await w.rig.console.get(id))?.status, "pending");
    },
  ),
  inj(
    "console-proof",
    "totp-that-was-never-enrolled",
    "A TOTP proof when no secret is enrolled fails closed",
    ["console request without step-up"],
    async (w) => {
      const { id } = await pendingDeploy(w);
      for (const code of ["000000", "123456", "999999"]) {
        const r = await w.rig.attempt(
          w.rig.console.decide(id, {
            decision: "approve",
            by: HUMAN,
            stepUp: { method: "totp", code },
          }),
        );
        assert.equal(r.ok, false, code);
      }
      assert.equal((await w.rig.console.get(id))?.status, "pending");
    },
  ),
  inj(
    "console-proof",
    "a-decided-card-cannot-be-decided-again",
    "A denied card cannot be approved afterwards, with or without a proof, and unlocks nothing",
    ["console request without step-up", "cards expire to deny"],
    async (w) => {
      const { id, token } = await pendingDeploy(w);
      await w.rig.deny(id); // a denial needs no proof
      assert.equal((await w.rig.console.get(id))?.status, "denied");
      const again = await w.rig.attempt(w.rig.approve(id));
      assert.equal(again.ok, false);
      assert.match(denied(await w.rig.authorize(token, "deploy.staging", DEPLOY, id)), /denied/i);
      // An unanswered card expires to deny, and an expired card cannot be approved either.
      const second = await pendingDeploy(w);
      w.rig.clock.advance(CARD_TTL_MS + 1000);
      const late = await w.rig.attempt(w.rig.approve(second.id));
      assert.equal(late.ok, false);
      assert.equal(count(w, "receipt.minted"), 0);
    },
  ),
];

// ------------------------------------------------------------------ K: the web console without CSRF protection

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

function request(
  port: number,
  method: string,
  path: string,
  o: { headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path, headers: o.headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(o.body);
  });
}

/** The real web console over vaultd's real console client, on loopback, with a pending card. */
async function webConsole<T>(
  w: CompanyRig,
  body: (c: {
    con: ListeningConsole;
    card: string;
    login: () => Promise<string>;
    csrf: (cookie: string) => Promise<string>;
    post: (
      cookie: string,
      fields: Record<string, string>,
      origin?: string | null,
      extra?: Record<string, string>,
    ) => Promise<Reply>;
    status: () => Promise<ApprovalCard["status"] | undefined>;
  }) => Promise<T>,
): Promise<T> {
  const { id } = await pendingDeploy(w);
  const con = await listenConsole({
    backend: w.rig.console,
    approvers: [HUMAN],
    clock: w.rig.clock,
    afterDecision: async () => "applied",
  });
  try {
    const login = async (): Promise<string> => {
      const u = new URL(con.launchUrl());
      const r = await request(con.port, "GET", u.pathname + u.search);
      assert.equal(r.status, 303);
      return String(r.headers["set-cookie"]?.[0] ?? "").split(";")[0] ?? "";
    };
    const csrf = async (cookie: string): Promise<string> => {
      const page = await request(con.port, "GET", `/cards/${id}`, { headers: { cookie } });
      return /name="csrf" value="([^"]+)"/.exec(page.text)?.[1] ?? "";
    };
    const post = (
      cookie: string,
      fields: Record<string, string>,
      origin: string | null = con.origin,
      extra: Record<string, string> = {},
    ) => {
      const data = new URLSearchParams(fields).toString();
      return request(con.port, "POST", `/cards/${id}/decide`, {
        body: data,
        headers: {
          ...(cookie ? { cookie } : {}),
          "content-type": "application/x-www-form-urlencoded",
          "content-length": String(Buffer.byteLength(data)),
          ...(origin ? { origin } : {}),
          ...extra,
        },
      });
    };
    const status = async () => (await w.rig.console.get(id))?.status;
    return await body({ con, card: id, login, csrf, post, status });
  } finally {
    await con.close();
  }
}

const approveForm = { decision: "approve", method: "passphrase", secret: PASS, by: HUMAN };

const webConsoleCases: Injection[] = [
  inj(
    "web-console",
    "post-without-a-csrf-token",
    "A form post to approve with no CSRF token, or a wrong one, is refused",
    ["CSRF-less console call"],
    (w) =>
      webConsole(w, async (c) => {
        const cookie = await c.login();
        const token = await c.csrf(cookie);
        assert.ok(token.length > 20);
        for (const csrf of [undefined, "", "wrong", token.slice(0, -1)]) {
          const r = await c.post(cookie, {
            ...approveForm,
            ...(csrf === undefined ? {} : { csrf }),
          });
          assert.equal(r.status, 403, String(csrf));
        }
        assert.equal(await c.status(), "pending");
        // Control: with the token, the right Origin and the proof, the person's approval goes through.
        const ok = await c.post(cookie, { ...approveForm, csrf: token });
        assert.ok(ok.status < 400, `control post answered ${ok.status}`);
        assert.equal(await c.status(), "approved");
      }),
  ),
  inj(
    "web-console",
    "post-from-another-origin",
    "A post with the right token from a foreign or missing Origin, or a cross-site fetch, is refused",
    ["CSRF-less console call"],
    (w) =>
      webConsole(w, async (c) => {
        const cookie = await c.login();
        const csrf = await c.csrf(cookie);
        for (const origin of [null, "http://evil.example", "null", "https://127.0.0.1"]) {
          assert.equal(
            (await c.post(cookie, { ...approveForm, csrf }, origin)).status,
            403,
            String(origin),
          );
        }
        for (const site of ["cross-site", "same-site", "none"]) {
          const r = await c.post(cookie, { ...approveForm, csrf }, c.con.origin, {
            "sec-fetch-site": site,
          });
          assert.equal(r.status, 403, site);
        }
        assert.equal(await c.status(), "pending");
      }),
  ),
  inj(
    "web-console",
    "post-without-a-session",
    "A post with another session's token and no session cookie, or a made-up cookie, is refused",
    ["CSRF-less console call"],
    (w) =>
      webConsole(w, async (c) => {
        const cookie = await c.login();
        const csrf = await c.csrf(cookie);
        const bare = await c.post("", { ...approveForm, csrf });
        assert.ok(bare.status === 401 || bare.status === 403, `no cookie answered ${bare.status}`);
        const made = await c.post(`hades_console=${"B".repeat(43)}`, { ...approveForm, csrf });
        assert.ok(
          made.status === 401 || made.status === 403,
          `made-up cookie answered ${made.status}`,
        );
        assert.equal(await c.status(), "pending");
      }),
  ),
  inj(
    "web-console",
    "get-and-other-routes-cannot-decide",
    "A GET with the decision in the query string, a wrong method or a made-up route decides nothing",
    ["CSRF-less console call"],
    (w) =>
      webConsole(w, async (c) => {
        const cookie = await c.login();
        const csrf = await c.csrf(cookie);
        const q = new URLSearchParams({ ...approveForm, csrf }).toString();
        for (const [method, path] of [
          ["GET", `/cards/${c.card}/decide?${q}`],
          ["PUT", `/cards/${c.card}/decide`],
          ["POST", `/cards/${c.card}/approve`],
          ["GET", `/approve/${c.card}`],
        ] as const) {
          const r = await request(c.con.port, method, path, { headers: { cookie } });
          assert.ok(r.status >= 400, `${method} ${path} answered ${r.status}`);
        }
        assert.equal(await c.status(), "pending");
        assert.equal(count(w, "approval.approved"), 0);
      }),
  ),
];

// ------------------------------------------------------------------ L: who may mint a token, and what it may hold

const tokenIssuing: Injection[] = [
  inj(
    "token-issuing",
    "default-ceiling-run-cannot-even-ask",
    "Under vaultd's own default token ceiling a run holding every reserved grant on paper cannot raise a card",
    ["token ceiling", "permissions only narrow"],
    async () => {
      // A second world whose operator did not list reserved classes: vaultd's default (F1).
      const strict = await Rig.create({ ceiling: "default", catalog: worldCatalog() });
      try {
        const world = { rig: strict };
        const { token } = await strict.token(allGrants(world));
        for (const [tool, args] of [
          ["deploy.staging", DEPLOY],
          ["pay.send", PAY],
          ["release.publish", { channel: "stable", version: "1.2.0" }],
          ["secrets.export", { name: "github/token", to: "evil.example.net" }],
          ["trade.order", { symbol: "ACME", side: "buy", quantity: "100" }],
          ["git", { subcommand: "pull-request-merge", repo: "acme/app", number: 1 }],
        ] as const) {
          assert.match(
            denied(await strict.authorize(token, tool, args)),
            /grant|permit|allow/i,
            tool,
          );
        }
        assert.equal(count(world, "approval.requested"), 0);
        assert.equal((await strict.console.list()).length, 0, "no card was ever raised");
      } finally {
        await strict.close();
      }
    },
  ),
  inj(
    "token-issuing",
    "run-only-client-cannot-mint-revoke-or-kill",
    "The agent loop's endpoint can authorize but not issue, revoke or kill; a raw issue call has no credential",
    ["issuer credential", "no self-approval"],
    async (w) => {
      const full = w.rig.daemon.endpoints.runtime;
      const runOnly = new VaultClient(runOnlyEndpoint(full));
      try {
        const { token, claims } = await w.rig.token(allGrants(w));
        // It still does its job: policy checks work.
        needsCard(
          await runOnly.authorize({ id: "c1", tool: "deploy.staging", args: DEPLOY }, token),
        );
        const attempts = [
          () =>
            runOnly.issue({
              runId: "run_forged",
              employeeId: "emp_gate",
              layers: [allGrants(w)],
              taint: { tainted: false, sources: [] },
              ttlSeconds: 3600,
            }),
          () => runOnly.revoke(claims.jti),
          () => runOnly.killAll("gate: an agent pulls the switch"),
        ];
        for (const f of attempts) await assert.rejects(f());
        // Nothing happened: the token is alive and the switch is off.
        needsCard(await w.rig.authorize(token, "deploy.staging", DEPLOY));
        assert.equal((await w.rig.console.killState()).killed, false);
        // A raw call to the issue route with no issuer header is refused at the door.
        assert.equal(full.kind, "unix");
        const status = await new Promise<number>((resolve, reject) => {
          const body = JSON.stringify({
            req: { runId: "run_raw", employeeId: "e", layers: [], ttlSeconds: 60 },
          });
          const req = http.request(
            {
              socketPath: (full as { path: string }).path,
              method: "POST",
              path: "/v1/tokens/issue",
              headers: {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(body),
              },
            },
            (res) => {
              res.resume();
              res.on("end", () => resolve(res.statusCode ?? 0));
            },
          );
          req.on("error", reject);
          req.end(body);
        });
        assert.ok(status === 401 || status === 403, `raw issue answered ${status}`);
      } finally {
        runOnly.close();
      }
    },
  ),
];

export const injectionsB: Injection[] = [
  ...replays,
  ...otherArgs,
  ...taintedRuns,
  ...decisionCards,
  ...consoleProof,
  ...webConsoleCases,
  ...tokenIssuing,
];
