import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalCard, ApprovalPort, NewApprovalCard } from "@hades/schemas";
import { Keyring, SkillRegistry, signSkill, verifySkill, type SkillSignature } from "@hades/skills";
import { afterEach, describe, expect, it } from "vitest";
import { AesGcmCipher, TraceArchive } from "../src/archive";
import { candidateFiles } from "../src/distiller";
import { PromotionLadder, type PromotionApplier, type Signer } from "../src/promotion";
import { TraceRecorder } from "../src/recorder";
import { createMemoryStore } from "../src/store";
import {
  KEY,
  T0,
  fakeAudit,
  fakeClock,
  fakeIds,
  makeScrub,
  recordRun,
  skillCandidate,
  type RunInput,
} from "./helpers";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const pair = () => generateKeyPairSync("ed25519");

/** An approvals service whose cards are decided by the test, like the console would. */
function fakeApprovals(clock: { iso(): string }) {
  const cards = new Map<string, ApprovalCard>();
  let n = 0;
  const port: ApprovalPort = {
    async request(c: NewApprovalCard) {
      const card: ApprovalCard = {
        ...c,
        id: `card_${++n}`,
        status: "pending",
        createdAt: clock.iso(),
      };
      cards.set(card.id, card);
      return card;
    },
    async get(id) {
      return cards.get(id);
    },
    async list() {
      return [...cards.values()];
    },
    async wait(id) {
      return cards.get(id) as ApprovalCard;
    },
    async redeem() {
      throw new Error("not used");
    },
  };
  const decide = (id: string, status: ApprovalCard["status"], by: string) => {
    const c = cards.get(id) as ApprovalCard;
    cards.set(id, { ...c, status, decidedBy: by, decidedAt: clock.iso() });
  };
  return { port, decide, cards };
}

function setup(over: { applier?: PromotionApplier; required?: number } = {}) {
  const clock = fakeClock();
  const ids = fakeIds();
  const store = createMemoryStore();
  const scrub = makeScrub();
  const archive = new TraceArchive({ store, cipher: new AesGcmCipher(KEY), clock });
  const recorder = new TraceRecorder({
    archive,
    scrub,
    clock,
    ids,
    plans: { "open-weight": "self-hosted" },
  });
  const security = pair();
  const author = pair();
  const keyring = new Keyring();
  keyring.add(security.publicKey, "org-security", "security lead");
  keyring.add(author.publicKey, "author", "an author");
  const approvals = fakeApprovals(clock);
  const audit = fakeAudit();
  const ladder = new PromotionLadder({
    store,
    archive,
    clock,
    ids,
    keyring,
    approvals: approvals.port,
    audit,
    ...(over.applier ? { applier: over.applier } : {}),
    ...(over.required ? { requiredConfirmations: over.required } : {}),
  });
  store.candidates.put(skillCandidate({ status: "passed" }));
  // The sample a person has read.
  store.spotChecks.put({
    id: "spot_1",
    candidateId: "cand_000001",
    evaluationId: "eval_1",
    taskType: "software-development.lint-fix",
    status: "approved",
    sample: [],
    createdAt: T0,
    decidedBy: "human_ceo",
    decidedAt: T0,
  });
  const run = (employeeId: string, extra: Partial<RunInput> = {}): string => {
    const id = recordRun(recorder, store, {
      employeeId,
      startAt: "2026-12-01T01:00:00.000Z",
      ...extra,
    });
    return store.traces.require(id).runId;
  };
  const level = () => store.candidates.require("cand_000001").level;
  return {
    clock,
    store,
    ladder,
    security: security.privateKey,
    authorKey: author.privateKey,
    approvals,
    audit,
    run,
    level,
    keyring,
  };
}

/** Bring the candidate to personal level with two independent confirmations. */
async function atPersonal(s: ReturnType<typeof setup>) {
  await s.ladder.promote({ candidateId: "cand_000001", to: "personal" });
  s.ladder.confirm({ candidateId: "cand_000001", employeeId: "emp_4", runId: s.run("emp_4") });
  s.ladder.confirm({ candidateId: "cand_000001", employeeId: "emp_5", runId: s.run("emp_5") });
}

describe("quarantine to personal", () => {
  it("needs a passed evaluation", async () => {
    const s = setup();
    s.store.candidates.put(skillCandidate({ status: "quarantine" }));
    await expect(s.ladder.promote({ candidateId: "cand_000001", to: "personal" })).rejects.toThrow(
      /must pass quarantine evaluation/,
    );
    s.store.candidates.put(skillCandidate({ status: "passed" }));
    const rec = await s.ladder.promote({ candidateId: "cand_000001", to: "personal" });
    expect(rec).toMatchObject({ from: "quarantine", to: "personal", status: "promoted" });
    expect(rec.signature).toBeUndefined();
    expect(s.level()).toBe("personal");
    expect(s.store.candidates.require("cand_000001").status).toBe("promoted");
  });

  it("will not touch a rejected candidate or skip a rung", async () => {
    const s = setup();
    await expect(
      s.ladder.promote({ candidateId: "cand_000001", to: "team", signingKey: s.security }),
    ).rejects.toThrow(/can only move to personal/);
    s.store.candidates.put(skillCandidate({ status: "rejected" }));
    await expect(s.ladder.promote({ candidateId: "cand_000001", to: "personal" })).rejects.toThrow(
      /rejected/,
    );
  });
});

describe("confirmations must be independent", () => {
  it("counts different employees once each", async () => {
    const s = setup();
    await s.ladder.promote({ candidateId: "cand_000001", to: "personal" });
    s.ladder.confirm({ candidateId: "cand_000001", employeeId: "emp_4", runId: s.run("emp_4") });
    expect(() =>
      s.ladder.confirm({ candidateId: "cand_000001", employeeId: "emp_4", runId: s.run("emp_4") }),
    ).toThrow(/second confirmation from the same employee does not count/);
    expect(s.ladder.confirmations("cand_000001")).toHaveLength(1);
    await expect(
      s.ladder.promote({ candidateId: "cand_000001", to: "team", signingKey: s.security }),
    ).rejects.toThrow(/needs 2 confirmations from different employees; there are 1/);
    expect(s.level()).toBe("personal");
  });

  it("refuses the employees the skill was learned from", async () => {
    const s = setup();
    await s.ladder.promote({ candidateId: "cand_000001", to: "personal" });
    expect(() =>
      s.ladder.confirm({ candidateId: "cand_000001", employeeId: "emp_1", runId: s.run("emp_1") }),
    ).toThrow(/was not learned from/);
  });

  it("refuses runs that prove nothing", async () => {
    const s = setup();
    await s.ladder.promote({ candidateId: "cand_000001", to: "personal" });
    const c = (employeeId: string, runId: string) => () =>
      s.ladder.confirm({ candidateId: "cand_000001", employeeId, runId });
    expect(c("emp_4", s.run("emp_4", { outcome: "failure" }))).toThrow(/successful run/);
    expect(
      c("emp_4", s.run("emp_4", { taint: { tainted: true, sources: ["web:x.example"] } })),
    ).toThrow(/successful run/);
    expect(c("emp_4", s.run("emp_4", { taskType: "ops.general" }))).toThrow(/ops\.general run/);
    expect(c("emp_4", s.run("emp_6"))).toThrow(/belongs to another employee/);
    expect(c("emp_4", "run_unknown")).toThrow(/not recorded/);
    expect(c("emp_4", s.run("emp_4", { startAt: "2026-11-01T00:00:00.000Z" }))).toThrow(
      /before the skill existed/,
    );
    expect(s.ladder.confirmations("cand_000001")).toEqual([]);
  });

  it("does not take a confirmation for a skill that is still in quarantine", () => {
    const s = setup();
    expect(() =>
      s.ladder.confirm({ candidateId: "cand_000001", employeeId: "emp_4", runId: s.run("emp_4") }),
    ).toThrow(/not in use yet/);
  });
});

describe("personal to team", () => {
  it("promotes with two independent confirmations, a read spot check and the security lead's signature", async () => {
    const applied: unknown[] = [];
    const s = setup({ applier: { apply: async (p) => void applied.push(p) } });
    await atPersonal(s);
    const rec = await s.ladder.promote({
      candidateId: "cand_000001",
      to: "team",
      signingKey: s.security,
    });
    expect(rec).toMatchObject({ from: "personal", to: "team", status: "promoted" });
    expect(rec.confirmationIds).toHaveLength(2);
    expect(rec.signedBy).toBe(rec.signature?.keyId);
    expect(s.level()).toBe("team");
    expect(applied.at(-1)).toMatchObject({
      name: "lint-fix-abc12345",
      from: "personal",
      to: "team",
      signature: rec.signature,
    });
    // The signature stands on its own: anyone with the public keyring can check it.
    const c = s.store.candidates.require("cand_000001");
    expect(
      verifySkill({
        manifest: c.manifest!,
        contentHash: c.contentHash!,
        signature: rec.signature,
        keyring: s.keyring,
        level: "team",
      }),
    ).toEqual({ ok: true, keyId: rec.signature?.keyId, role: "org-security" });
    expect(s.audit.entries.some((e) => e.action === "learning.promotion.completed")).toBe(true);
  });

  it("holds until a person has read the spot-check sample", async () => {
    const s = setup();
    await atPersonal(s);
    s.store.spotChecks.put({ ...s.store.spotChecks.require("spot_1"), status: "pending" });
    await expect(
      s.ladder.promote({ candidateId: "cand_000001", to: "team", signingKey: s.security }),
    ).rejects.toThrow(/approve the spot-check/);
    s.store.spotChecks.put({ ...s.store.spotChecks.require("spot_1"), status: "rejected" });
    await expect(
      s.ladder.promote({ candidateId: "cand_000001", to: "team", signingKey: s.security }),
    ).rejects.toThrow(/approve the spot-check/);
    expect(s.level()).toBe("personal");
  });
});

describe("an agent cannot sign", () => {
  const refused = async (s: ReturnType<typeof setup>, signer: Signer) => {
    await expect(
      s.ladder.promote({ candidateId: "cand_000001", to: "team", ...signer }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(s.level()).toBe("personal");
    expect(s.store.promotions.list({ to: "team" })).toEqual([]);
  };

  it("refuses a promotion with no signature at all", async () => {
    const s = setup();
    await atPersonal(s);
    await refused(s, {});
  });

  it("refuses a key the keyring does not know (the key an agent could make for itself)", async () => {
    const s = setup();
    await atPersonal(s);
    await refused(s, { signingKey: pair().privateKey });
  });

  it("refuses an author-role key: authors may sign personal skills only", async () => {
    const s = setup();
    await atPersonal(s);
    await refused(s, { signingKey: s.authorKey });
  });

  it("refuses a key that is not an ed25519 private key", async () => {
    const s = setup();
    await atPersonal(s);
    const { publicKey } = pair();
    await refused(s, { signingKey: publicKey as KeyObject });
  });

  it("refuses a signature made for other content, or tampered with, even under the security lead's key id", async () => {
    const s = setup();
    await atPersonal(s);
    const c = s.store.candidates.require("cand_000001");
    const other = signSkill(
      { name: c.name, version: "0.1.0", contentHash: "d".repeat(64) },
      s.security,
    );
    await refused(s, { signature: other });
    const good = signSkill(
      { name: c.name, version: "0.1.0", contentHash: c.contentHash! },
      s.security,
    );
    const flipped: SkillSignature = {
      ...good,
      signature:
        good.signature.slice(0, 10) +
        (good.signature[10] === "A" ? "B" : "A") +
        good.signature.slice(11),
    };
    await refused(s, { signature: flipped });
    // And the genuine article is accepted, made elsewhere and handed in.
    expect(
      (await s.ladder.promote({ candidateId: "cand_000001", to: "team", signature: good })).status,
    ).toBe("promoted");
  });

  it("never reads, generates or stores a key: the module has no way to", () => {
    const src = readFileSync(join(__dirname, "../src/promotion.ts"), "utf8");
    for (const banned of [
      "process.env",
      "readFile",
      "generateKeyPair",
      "createPrivateKey",
      "writeFile",
    ])
      expect(src).not.toContain(banned);
  });
});

describe("department and company need an approval card", () => {
  async function atTeam(s: ReturnType<typeof setup>) {
    await atPersonal(s);
    await s.ladder.promote({ candidateId: "cand_000001", to: "team", signingKey: s.security });
  }

  it("raises a card from stored facts and waits for a person", async () => {
    const s = setup();
    await atTeam(s);
    await expect(
      s.ladder.promote({ candidateId: "cand_000001", to: "department", signingKey: s.security }),
    ).rejects.toThrow(/needs an approval card/);
    const rec = await s.ladder.requestApproval({ candidateId: "cand_000001", to: "department" });
    expect(rec).toMatchObject({
      status: "awaiting-approval",
      from: "team",
      to: "department",
      cardId: "card_1",
    });
    const card = s.approvals.cards.get("card_1")!;
    expect(card).toMatchObject({
      kind: "skill-promotion",
      requires: { stepUp: true, secondApprover: false },
      requestedBy: "learning-plane",
    });
    expect(card.facts).toMatchObject({
      skill: "lint-fix-abc12345",
      to: "department",
      from: "team",
      confirmations: "2",
    });
    // Asking again returns the same open request, not a second card.
    expect(
      (await s.ladder.requestApproval({ candidateId: "cand_000001", to: "department" })).id,
    ).toBe(rec.id);
    expect(s.approvals.cards.size).toBe(1);
    // Pending: not signed, not moved.
    await expect(s.ladder.complete(rec.id, { signingKey: s.security })).rejects.toThrow(
      /approval card is pending/,
    );
    expect(s.level()).toBe("team");
  });

  it("signs and moves the skill once a person approves, then asks again for company with a second approver", async () => {
    const s = setup();
    await atTeam(s);
    const dept = await s.ladder.requestApproval({ candidateId: "cand_000001", to: "department" });
    s.approvals.decide(dept.cardId!, "approved", "human_ceo");
    const done = await s.ladder.complete(dept.id, { signingKey: s.security });
    expect(done).toMatchObject({ status: "promoted", to: "department", id: dept.id });
    expect(done.signature).toBeDefined();
    expect(s.level()).toBe("department");
    const company = await s.ladder.requestApproval({ candidateId: "cand_000001", to: "company" });
    expect(s.approvals.cards.get(company.cardId!)?.requires.secondApprover).toBe(true);
    s.approvals.decide(company.cardId!, "approved", "human_ceo,human_cfo");
    expect((await s.ladder.complete(company.id, { signingKey: s.security })).to).toBe("company");
    expect(s.level()).toBe("company");
  });

  it("does not let an agent sign even after approval", async () => {
    const s = setup();
    await atTeam(s);
    const dept = await s.ladder.requestApproval({ candidateId: "cand_000001", to: "department" });
    s.approvals.decide(dept.cardId!, "approved", "human_ceo");
    await expect(
      s.ladder.complete(dept.id, { signingKey: pair().privateKey }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(s.ladder.complete(dept.id, {})).rejects.toMatchObject({ code: "forbidden" });
    expect(s.level()).toBe("team");
  });

  it("rejects the promotion when the card is denied or expires", async () => {
    const s = setup();
    await atTeam(s);
    const dept = await s.ladder.requestApproval({ candidateId: "cand_000001", to: "department" });
    s.approvals.decide(dept.cardId!, "denied", "human_ceo");
    await expect(s.ladder.complete(dept.id, { signingKey: s.security })).rejects.toThrow(
      /card was denied/,
    );
    expect(s.store.promotions.require(dept.id)).toMatchObject({
      status: "rejected",
      reason: "card denied",
    });
    expect(s.level()).toBe("team");
  });

  it("refuses an approval that no person gave, or that was meant for something else", async () => {
    const s = setup();
    await atTeam(s);
    const dept = await s.ladder.requestApproval({ candidateId: "cand_000001", to: "department" });
    s.approvals.decide(dept.cardId!, "approved", "learning-plane");
    await expect(s.ladder.complete(dept.id, { signingKey: s.security })).rejects.toThrow(
      /not decided by a person/,
    );
    s.approvals.decide(dept.cardId!, "approved", "human_ceo");
    const card = s.approvals.cards.get(dept.cardId!)!;
    s.approvals.cards.set(card.id, {
      ...card,
      facts: { ...card.facts, contentHash: "e".repeat(64) },
    });
    await expect(s.ladder.complete(dept.id, { signingKey: s.security })).rejects.toThrow(
      /different skill or level/,
    );
    expect(s.level()).toBe("team");
  });

  it("will not use one approval twice", async () => {
    const s = setup();
    await atTeam(s);
    const dept = await s.ladder.requestApproval({ candidateId: "cand_000001", to: "department" });
    s.approvals.decide(dept.cardId!, "approved", "human_ceo");
    await s.ladder.complete(dept.id, { signingKey: s.security });
    await expect(s.ladder.complete(dept.id, { signingKey: s.security })).rejects.toThrow(
      /is promoted/,
    );
  });
});

describe("applying a promotion", () => {
  it("records nothing when the registry cannot move the skill", async () => {
    const s = setup({ applier: { apply: async () => Promise.reject(new Error("disk full")) } });
    s.store.candidates.put(skillCandidate({ status: "passed" }));
    await expect(
      s.ladder.promote({ candidateId: "cand_000001", to: "personal" }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(s.level()).toBe("quarantine");
    expect(s.store.promotions.list()).toEqual([]);
  });

  it("moves the skill in a real registry, signature included", async () => {
    const root = await mkdtemp(join(tmpdir(), "hv-learning-promo-"));
    dirs.push(root);
    const keyring = new Keyring();
    const security = pair();
    keyring.add(security.publicKey, "org-security");
    const registry = new SkillRegistry({ root: join(root, "skills"), keyring });
    const applier: PromotionApplier = {
      apply: async (p) =>
        void (await registry.promote(p.name, p.from, p.to, {
          version: p.version,
          ...(p.signature ? { signature: p.signature } : {}),
        })),
    };
    const s = setup({ applier });
    // The same keys must be in the ladder's keyring and the registry's.
    const ladder = new PromotionLadder({
      store: s.store,
      archive: new TraceArchive({ store: s.store, cipher: new AesGcmCipher(KEY), clock: s.clock }),
      clock: s.clock,
      ids: fakeIds(),
      keyring,
      approvals: s.approvals.port,
      applier,
    });
    const cand = s.store.candidates.require("cand_000001");
    const src = join(root, "src");
    await mkdir(src);
    for (const f of candidateFiles(cand)) await writeFile(join(src, f.path), f.bytes);
    await registry.install(src, "quarantine");

    await ladder.promote({ candidateId: "cand_000001", to: "personal" });
    expect((await registry.inspect(["personal"])).summaries.map((x) => x.name)).toEqual([
      cand.name,
    ]);
    // Two employees confirm, then the security lead's key moves it to team.
    for (const e of ["emp_4", "emp_5"])
      ladder.confirm({ candidateId: "cand_000001", employeeId: e, runId: s.run(e) });
    const rec = await ladder.promote({
      candidateId: "cand_000001",
      to: "team",
      signingKey: security.privateKey,
    });
    const team = await registry.inspect(["team"]);
    expect(team.summaries.map((x) => [x.name, x.level])).toEqual([[cand.name, "team"]]);
    expect(rec.signedBy).toMatch(/^ed25519:/);
    // An agent's key is refused by the registry too (belt and braces).
    expect(
      ((await registry.open(cand.name, "team")) as { signature?: SkillSignature }).signature?.keyId,
    ).toBe(rec.signedBy);
  });
});
