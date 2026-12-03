import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  signRevocationList,
  signSkill,
  SkillError,
  SkillRegistry,
  type RegistryOptions,
} from "../src";
import { KEYS, makeSkill, SIGNED_AT, testKeyring, tmpDir } from "./helpers";

/*
 * F18: the downgrade floor. The highest version ever installed at any level is kept per name in
 * `<root>/floors/<name>.json`, outside every version directory, so removing or demoting the
 * newest release cannot make an older signed release installable again.
 */

const NOW = new Date("2026-02-01T00:00:00.000Z");
const NAME = "demo-skill";

async function newRegistry(over: Partial<RegistryOptions> = {}) {
  const root = over.root ?? join(await tmpDir(), "registry");
  const reg = new SkillRegistry({ keyring: testKeyring(), now: () => NOW, ...over, root });
  return { root, reg };
}

/** The error code of a refused call, or "ok". */
async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof SkillError) return e.code;
    throw e;
  }
  return "ok";
}

async function refusal(p: Promise<unknown>): Promise<SkillError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof SkillError) return e;
    throw e;
  }
  throw new Error("expected a refusal");
}

/** A release signed by the org key. The body names the version, so each release has its own hash. */
const signed = (version: string, name = NAME) =>
  makeSkill({
    manifest: { name, version },
    body: `# ${name} ${version}\n`,
    signWith: KEYS.org.privateKey,
  });

/** The same, unsigned: fine for quarantine and personal. */
const plain = (version: string, name = NAME) =>
  makeSkill({ manifest: { name, version }, body: `# ${name} ${version}\n` });

const floorPath = (root: string, name = NAME) => join(root, "floors", `${name}.json`);
const floorOf = async (root: string, name = NAME): Promise<string | undefined> =>
  (JSON.parse(await readFile(floorPath(root, name), "utf8")) as { floor?: string }).floor;

const revocationList = (body: { sequence: number; entries: object[] }) =>
  signRevocationList(
    { ...body, issuedAt: NOW.toISOString(), revokedKeys: [] } as never,
    KEYS.org.privateKey,
  );

const where = async (reg: SkillRegistry) => (await reg.list()).map((e) => `${e.level}/${e.active}`);

describe("downgrade floor: what the level forgets, the floor remembers", () => {
  it("refuses the old signed release after the newer one was demoted (the reported sequence)", async () => {
    const { reg, root } = await newRegistry();
    const v1 = await signed("1.0.0");
    const v2 = await signed("2.0.0");
    await reg.install(v1, "team");
    await reg.install(v2, "team");
    await reg.remove(NAME, "team", "1.0.0");
    // While 2.0.0 is installed, the level refuses the old release by itself, as before.
    expect(await codeOf(reg.install(v1, "team"))).toBe("downgrade");

    // Demoting the newest release empties the team level: no record of 2.0.0 is left there.
    await reg.demote(NAME, "team", "quarantine", { version: "2.0.0" });
    expect(await reg.list("team")).toEqual([]);
    expect(existsSync(join(root, "team", NAME))).toBe(false);

    // The floor still knows, so the old signed release is refused instead of becoming active.
    const err = await refusal(reg.install(v1, "team"));
    expect(err.code).toBe("downgrade");
    expect(err.detail).toEqual({ floor: "2.0.0" });
    expect(await reg.list("team")).toEqual([]);
    expect(await codeOf(reg.open(NAME, "team"))).toBe("not-installed");

    // A new registry on the same directory (a new process) reads the same floor.
    const fresh = await newRegistry({ root });
    expect(await codeOf(fresh.reg.install(v1, "team"))).toBe("downgrade");

    // Equal to the floor is fine: the demoted release itself can go back.
    expect((await reg.install(v2, "team")).version).toBe("2.0.0");
    expect((await reg.open(NAME, "team")).manifest.version).toBe("2.0.0");
  });

  it("refuses the old release after the newer one was removed, at any level", async () => {
    const { reg, root } = await newRegistry();
    const v1 = await signed("1.0.0");
    await reg.install(v1, "team");
    await reg.install(await signed("2.0.0"), "team");
    await reg.remove(NAME, "team", "2.0.0"); // 1.0.0 is still installed and active again
    await reg.remove(NAME, "team", "1.0.0"); // the level is empty now: its state record is gone
    expect(existsSync(join(root, "team", NAME))).toBe(false);

    expect(await codeOf(reg.install(v1, "team"))).toBe("downgrade");
    // The floor is per name, not per level.
    expect(await codeOf(reg.install(v1, "personal"))).toBe("downgrade");
    expect(await reg.list()).toEqual([]);
    expect(await floorOf(root)).toBe("2.0.0");
  });

  it("still installs an equal or newer release, and the floor follows the highest", async () => {
    const { reg, root } = await newRegistry();
    await reg.install(await signed("2.0.0"), "team");
    await reg.remove(NAME, "team", "2.0.0");

    const again = await reg.install(await signed("2.0.0"), "team"); // equal to the floor
    expect(again).toMatchObject({ version: "2.0.0", unchanged: false });
    expect((await reg.install(await signed("2.0.1"), "team")).version).toBe("2.0.1");
    expect(await floorOf(root)).toBe("2.0.1");

    expect((await reg.install(await signed("3.0.0-rc.1"), "team")).version).toBe("3.0.0-rc.1");
    expect(await floorOf(root)).toBe("3.0.0-rc.1");
    // A pre-release sorts below its own release, and below the floor once that is installed.
    expect(await codeOf(reg.install(await signed("3.0.0-beta.1"), "team"))).toBe("downgrade");
    expect((await reg.install(await signed("3.0.0"), "team")).version).toBe("3.0.0");
    expect(await codeOf(reg.install(await signed("3.0.0-rc.2"), "team"))).toBe("downgrade");
    expect(await floorOf(root)).toBe("3.0.0");
    expect((await reg.list("team"))[0]?.versions).toEqual([
      "2.0.0",
      "2.0.1",
      "3.0.0-rc.1",
      "3.0.0",
    ]);
  });

  it("starts at the first install, at any level, and moving between levels never lowers it", async () => {
    const { reg, root } = await newRegistry();
    // Quarantine counts: a release held only there raises the floor for the name.
    await reg.install(await plain("2.0.0"), "quarantine");
    expect(await floorOf(root)).toBe("2.0.0");
    expect(await codeOf(reg.install(await signed("1.0.0"), "team"))).toBe("downgrade");
    expect(await codeOf(reg.install(await plain("1.5.0"), "personal"))).toBe("downgrade");
    // Another name has a floor of its own.
    expect((await reg.install(await plain("1.0.0", "other-skill"), "personal")).version).toBe(
      "1.0.0",
    );
    expect(await floorOf(root, "other-skill")).toBe("1.0.0");
    expect(await floorOf(root)).toBe("2.0.0");

    // Promote and demote install the same version at the target level; the floor stays put.
    await reg.install(await signed("3.0.0"), "personal");
    await reg.promote(NAME, "personal", "team"); // the signature file travels with the skill
    expect(await floorOf(root)).toBe("3.0.0");
    await reg.demote(NAME, "team", "quarantine");
    expect(await floorOf(root)).toBe("3.0.0");
    expect(await reg.list("team")).toEqual([]);
    expect(await codeOf(reg.install(await signed("2.9.0"), "team"))).toBe("downgrade");
  });

  it("counts a release that was revoked after it was installed", async () => {
    const { reg, root } = await newRegistry();
    const v1 = await signed("1.0.0");
    await reg.install(v1, "team");
    await reg.install(await signed("2.0.0"), "team");
    reg.setRevocations(
      revocationList({
        sequence: 1,
        entries: [{ name: NAME, version: "2.0.0", reason: "flawed" }],
      }),
    );
    // Revoked, so it no longer opens. Taking it out must not make the older release eligible.
    expect(await codeOf(reg.open(NAME, "team", "2.0.0"))).toBe("revoked");
    await reg.remove(NAME, "team", "2.0.0");
    await reg.remove(NAME, "team", "1.0.0");
    expect(await codeOf(reg.install(v1, "team"))).toBe("downgrade");
    // The revoked release itself is still refused for being revoked.
    expect(await codeOf(reg.install(await signed("2.0.0"), "team"))).toBe("revoked");
    expect(await floorOf(root)).toBe("2.0.0");
  });

  it("will not promote a stale quarantined copy past the floor", async () => {
    const { reg } = await newRegistry();
    await reg.install(await plain("1.0.0"), "quarantine");
    await reg.install(await signed("2.0.0"), "team");
    const held = await reg.open(NAME, "quarantine");
    const sig = signSkill(
      { name: NAME, version: "1.0.0", contentHash: held.contentHash },
      KEYS.org.privateKey,
      { now: SIGNED_AT },
    );
    // Personal has no record of the name, so only the floor can refuse that one.
    expect(await codeOf(reg.promote(NAME, "quarantine", "personal", { signature: sig }))).toBe(
      "downgrade",
    );
    expect(await codeOf(reg.promote(NAME, "quarantine", "team", { signature: sig }))).toBe(
      "downgrade",
    );
    // The refused promotions installed nothing and left the source where it was.
    expect(await where(reg)).toEqual(["quarantine/1.0.0", "team/2.0.0"]);
  });

  it("will not demote an older release either: a level change installs, so the floor applies", async () => {
    const { reg } = await newRegistry();
    await reg.install(await signed("1.0.0"), "team");
    await reg.install(await signed("2.0.0"), "team");
    expect(await codeOf(reg.demote(NAME, "team", "quarantine", { version: "1.0.0" }))).toBe(
      "downgrade",
    );
    expect((await reg.list("team"))[0]?.versions).toEqual(["1.0.0", "2.0.0"]);
    expect(await reg.list("quarantine")).toEqual([]);
    // Taking it out of service is still possible.
    await reg.remove(NAME, "team", "1.0.0");
    expect((await reg.list("team"))[0]?.versions).toEqual(["2.0.0"]);
  });
});

describe("downgrade floor: where it lives and when it is written", () => {
  it("is one small file per name outside the skill's directories, so removing versions keeps it", async () => {
    const { reg, root } = await newRegistry();
    await reg.install(await signed("2.0.0"), "team");
    await reg.install(await plain("1.0.0", "other-skill"), "personal");
    await reg.remove(NAME, "team", "2.0.0");
    expect(existsSync(join(root, "team", NAME))).toBe(false);
    expect((await readdir(join(root, "floors"))).sort()).toEqual([
      `${NAME}.json`,
      "other-skill.json",
    ]);
    expect(JSON.parse(await readFile(floorPath(root), "utf8"))).toEqual({
      name: NAME,
      floor: "2.0.0",
    });
  });

  it("catches a registry from before floors existed up when a version is removed", async () => {
    const { reg, root } = await newRegistry();
    const v1 = await signed("1.0.0");
    await reg.install(v1, "team");
    await reg.install(await signed("2.0.0"), "team");
    // The old layout: state records only.
    await rm(join(root, "floors"), { recursive: true });
    expect(existsSync(floorPath(root))).toBe(false);

    // Removing records what the level held before it deletes anything ...
    await reg.remove(NAME, "team", "2.0.0");
    expect(await floorOf(root)).toBe("2.0.0");
    // ... so after the level is emptied the old release is still out.
    await reg.remove(NAME, "team", "1.0.0");
    expect(await codeOf(reg.install(v1, "team"))).toBe("downgrade");
  });

  it("does not raise the floor for an install that failed before it committed", async () => {
    let fail = true;
    const { reg, root } = await newRegistry({
      beforeCommit: () => {
        if (fail) throw new Error("disk full");
      },
    });
    await expect(reg.install(await plain("5.0.0"), "personal")).rejects.toThrow("disk full");
    expect(existsSync(floorPath(root))).toBe(false);
    fail = false;
    expect((await reg.install(await plain("1.0.0"), "personal")).version).toBe("1.0.0");
  });

  it("keeps the floor raised when the state record cannot be written, and the same version installs again", async () => {
    const { reg, root } = await newRegistry();
    const stateDir = join(root, "personal", NAME, "state.json");
    await mkdir(stateDir, { recursive: true }); // makes the state rename fail
    const v2 = await plain("2.0.0");
    await expect(reg.install(v2, "personal")).rejects.toThrow();
    expect(existsSync(join(root, "personal", NAME, "2.0.0"))).toBe(false);
    // Erring on the refusing side: the floor was written first, so no version is ever visible
    // without it. Retrying the same version is fine; going below it is not.
    expect(await floorOf(root)).toBe("2.0.0");
    await rm(stateDir, { recursive: true });
    expect(await codeOf(reg.install(await plain("1.0.0"), "personal"))).toBe("downgrade");
    expect((await reg.install(v2, "personal")).version).toBe("2.0.0");
  });
});

describe("downgrade floor: a record that cannot be trusted fails closed", () => {
  const damaged: [string, string][] = [
    ["not JSON", "{ corrupt"],
    ["empty", ""],
    ["an array", "[]"],
    ["null", "null"],
    ["not a version", JSON.stringify({ name: NAME, floor: "banana" })],
    ["a version only the loose pattern accepts", JSON.stringify({ name: NAME, floor: "01.0.0" })],
    ["a number", JSON.stringify({ name: NAME, floor: 2 })],
    ["carrying an extra key", JSON.stringify({ name: NAME, floor: "2.0.0", note: "x" })],
    ["another name's record", JSON.stringify({ name: "other-skill", floor: "2.0.0" })],
    ["missing its name", JSON.stringify({ floor: "2.0.0" })],
  ];

  it.each(damaged)(
    "refuses installs, and does not reset, when the file is %s",
    async (_why, content) => {
      const { reg, root } = await newRegistry();
      await reg.install(await signed("2.0.0"), "team");
      await writeFile(floorPath(root), content);

      // Every way in is refused: older, newer, a repeat of what is installed, and level changes.
      for (const version of ["1.0.0", "2.0.0", "3.0.0"]) {
        const code = await codeOf(reg.install(await signed(version), "team"));
        expect(code, `team ${version}`).toBe("tampered-at-rest");
        const q = await codeOf(reg.install(await plain(version), "quarantine"));
        expect(q, `quarantine ${version}`).toBe("tampered-at-rest");
      }
      expect(await codeOf(reg.demote(NAME, "team", "quarantine"))).toBe("tampered-at-rest");
      expect(await codeOf(reg.remove(NAME, "team", "2.0.0"))).toBe("tampered-at-rest");

      // Nothing moved, and the bad file was left for a person to look at, not rewritten.
      expect(await where(reg)).toEqual(["team/2.0.0"]);
      expect(await readFile(floorPath(root), "utf8")).toBe(content);

      // Repaired, the floor is back in force: the refusals lost nothing.
      await writeFile(floorPath(root), JSON.stringify({ name: NAME, floor: "2.0.0" }));
      expect(await codeOf(reg.install(await signed("1.0.0"), "team"))).toBe("downgrade");
      expect((await reg.install(await signed("3.0.0"), "team")).version).toBe("3.0.0");
    },
  );

  it("refuses installs when the file cannot be read at all, and only for that name", async () => {
    const { reg, root } = await newRegistry();
    await reg.install(await signed("2.0.0"), "team");
    await rm(floorPath(root));
    await mkdir(floorPath(root)); // a directory where the file belongs: reading it fails (EISDIR)
    expect(await codeOf(reg.install(await signed("3.0.0"), "team"))).toBe("tampered-at-rest");
    expect(await codeOf(reg.install(await signed("1.0.0"), "team"))).toBe("tampered-at-rest");
    expect(await codeOf(reg.remove(NAME, "team", "2.0.0"))).toBe("tampered-at-rest");
    expect(await where(reg)).toEqual(["team/2.0.0"]);
    // One damaged record blocks its own name and nothing else.
    expect((await reg.install(await plain("1.0.0", "other-skill"), "personal")).version).toBe(
      "1.0.0",
    );
  });

  it("refuses installs when the floors directory is not a directory", async () => {
    const { reg, root } = await newRegistry();
    await reg.install(await signed("2.0.0"), "team");
    await rm(join(root, "floors"), { recursive: true });
    await writeFile(join(root, "floors"), "not a directory"); // reading below it fails (ENOTDIR)
    expect(await codeOf(reg.install(await signed("3.0.0"), "team"))).toBe("tampered-at-rest");
    expect(await codeOf(reg.install(await plain("1.0.0", "other-skill"), "personal"))).toBe(
      "tampered-at-rest",
    );
    expect(await where(reg)).toEqual(["team/2.0.0"]);
  });

  it("does not stop rollback, which installs nothing", async () => {
    const { reg, root } = await newRegistry();
    await reg.install(await signed("1.0.0"), "team");
    await reg.install(await signed("2.0.0"), "team");
    await writeFile(floorPath(root), "{ corrupt");
    expect(await reg.rollback(NAME, "team")).toBe("1.0.0");
    expect((await reg.open(NAME, "team")).manifest.version).toBe("1.0.0");
  });
});

describe("downgrade floor: rollback is the only way down, and it leaves the floor alone", () => {
  it("re-activates an installed older release and pins it, with the floor unchanged", async () => {
    const { reg, root } = await newRegistry();
    for (const v of ["1.0.0", "2.0.0", "3.0.0"]) await reg.install(await signed(v), "team");
    const active = async () => (await reg.open(NAME, "team")).manifest.version;

    expect(await reg.rollback(NAME, "team")).toBe("2.0.0");
    expect(await active()).toBe("2.0.0");
    expect((await reg.list("team"))[0]).toMatchObject({ active: "2.0.0", pinned: true });
    // The floor records what was installed, not what runs, so a rollback does not move it ...
    expect(await floorOf(root)).toBe("3.0.0");
    // ... and a new install below it is refused whatever is active,
    expect(await codeOf(reg.install(await signed("2.5.0"), "team"))).toBe("downgrade");
    // while one at or above it is accepted and, the rollback being pinned, does not go active.
    await reg.install(await signed("3.0.1"), "team");
    expect(await active()).toBe("2.0.0");
    expect(await floorOf(root)).toBe("3.0.1");

    // Further down, to a named version, while that version is still installed.
    expect(await reg.rollback(NAME, "team", "1.0.0")).toBe("1.0.0");
    expect(await active()).toBe("1.0.0");
    expect(await floorOf(root)).toBe("3.0.1");
  });

  it("cannot bring back a release that was removed, by rollback or by install", async () => {
    const { reg } = await newRegistry();
    const v1 = await signed("1.0.0");
    await reg.install(v1, "team");
    // The newer release is at another level, so the team level's own record cannot refuse
    // the reinstall below: only the floor can.
    await reg.install(await signed("2.0.0"), "personal");
    await reg.remove(NAME, "team", "1.0.0");
    expect(await reg.list("team")).toEqual([]);
    expect(await codeOf(reg.rollback(NAME, "team", "1.0.0"))).toBe("not-installed");
    expect(await codeOf(reg.rollback(NAME, "team"))).toBe("not-installed");
    expect(await codeOf(reg.install(v1, "team"))).toBe("downgrade");
    expect(await reg.list("team")).toEqual([]);
    expect(await where(reg)).toEqual(["personal/2.0.0"]);
  });
});
