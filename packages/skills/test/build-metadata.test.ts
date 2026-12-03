import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RevocationList, signRevocationList, SkillError, SkillRegistry } from "../src";
import { VersionFloors } from "../src/floors";
import { KEYS, makeSkill, testKeyring, tmpDir } from "./helpers";

/*
 * F22 (fourth internal pass): build metadata. `2.0.0+rebuild` has the same precedence as `2.0.0`,
 * so the downgrade checks (which compare by precedence) saw it as neither older nor newer, while
 * `version-exists` and revocations (which compare the string) saw a different release. A signed
 * `2.0.0+rebuild` with other content installed beside `2.0.0` and became the active version, and a
 * revocation of `name@2.0.0` did not name it. A release is major.minor.patch with an optional
 * pre-release tag; a rebuild takes a new number.
 *
 * And the floor's get-then-write: two raises at once could end with the lower value written last.
 */

const NOW = new Date("2026-02-01T00:00:00.000Z");
const NAME = "demo-skill";

async function newRegistry() {
  const root = join(await tmpDir(), "registry");
  return { root, reg: new SkillRegistry({ root, keyring: testKeyring(), now: () => NOW }) };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof SkillError) return e.code;
    throw e;
  }
  return "ok";
}

const signed = (version: string, body = `# ${NAME} ${version}\n`) =>
  makeSkill({ manifest: { name: NAME, version }, body, signWith: KEYS.org.privateKey });
const plain = (version: string) =>
  makeSkill({ manifest: { name: NAME, version }, body: `# ${NAME} ${version}\n` });

describe("F22: a skill version has no build metadata", () => {
  it("refuses a signed rebuild of an installed version, which used to install beside it and win", async () => {
    const { reg } = await newRegistry();
    await reg.install(await signed("2.0.0"), "team");
    const rebuilt = await signed("2.0.0+rebuild", "# demo-skill 2.0.0, different content\n");
    expect(await codeOf(reg.install(rebuilt, "team"))).toBe("invalid-manifest");
    expect((await reg.list("team")).map((e) => e.active)).toEqual(["2.0.0"]);
    expect((await reg.open(NAME, "team")).manifest.version).toBe("2.0.0");
  });

  it("refuses it at every level, quarantine included, and leaves no trace", async () => {
    const { reg, root } = await newRegistry();
    for (const level of ["quarantine", "personal"] as const) {
      expect(await codeOf(reg.install(await plain("1.0.0+x"), level)), level).toBe(
        "invalid-manifest",
      );
    }
    for (const level of ["team", "department", "company"] as const) {
      expect(await codeOf(reg.install(await signed("1.0.0+x"), level)), level).toBe(
        "invalid-manifest",
      );
    }
    expect(await reg.list()).toEqual([]);
    expect(existsSync(join(root, "floors"))).toBe(false);
    // Nothing was staged or left half installed under any level.
    for (const entry of await readdir(root).catch(() => [])) {
      expect(await readdir(join(root, entry)).catch(() => []), entry).toEqual([]);
    }
  });

  it("refuses a pre-release with build metadata, and still takes plain pre-releases", async () => {
    const { reg } = await newRegistry();
    expect(await codeOf(reg.install(await plain("1.0.0-rc.1+build.5"), "quarantine"))).toBe(
      "invalid-manifest",
    );
    expect(await codeOf(reg.install(await plain("1.0.0-rc.1"), "quarantine"))).toBe("ok");
    expect(await codeOf(reg.install(await plain("1.0.0"), "quarantine"))).toBe("ok");
  });

  it("says why, so the author knows to bump the version", async () => {
    const { reg } = await newRegistry();
    const err = await reg.install(await plain("1.2.3+meta"), "quarantine").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SkillError);
    expect((err as SkillError).message).toMatch(/build metadata.*not allowed.*new version number/);
  });
});

describe("F22: a revocation names a release, whatever build metadata it carries", () => {
  const list = () =>
    RevocationList.verify(
      signRevocationList(
        {
          sequence: 1,
          issuedAt: NOW.toISOString(),
          revokedKeys: [],
          entries: [
            { name: NAME, version: "1.0.0", reason: "flawed" },
            {
              name: NAME,
              version: "3.0.0+old",
              contentHash: "a".repeat(64),
              reason: "x",
            },
          ],
        } as never,
        KEYS.org.privateKey,
      ),
      testKeyring(),
    );

  it("matches `1.0.0+x` against an entry for `1.0.0`, and the other way round", () => {
    const revocations = list();
    const hash = "b".repeat(64);
    expect(revocations.find(NAME, "1.0.0", hash)).toBeDefined();
    expect(revocations.find(NAME, "1.0.0+x", hash)).toBeDefined();
    expect(revocations.find(NAME, "1.0.0+x.y", hash)).toBeDefined();
    // An entry with a content hash still needs that hash, and a different name is a different skill.
    expect(revocations.find(NAME, "3.0.0", hash)).toBeUndefined();
    expect(revocations.find(NAME, "3.0.0+other", "a".repeat(64))).toBeDefined();
    expect(revocations.find("other-skill", "1.0.0", hash)).toBeUndefined();
    expect(revocations.find(NAME, "1.0.1", hash)).toBeUndefined();
  });
});

describe("the downgrade floor under concurrent raises", () => {
  it("never ends lower than the highest version asked for, whatever order they finish in", async () => {
    const root = join(await tmpDir(), "registry");
    // Two objects over one directory, as two registries in one process would be.
    const a = new VersionFloors(root);
    const b = new VersionFloors(root);
    for (let round = 0; round < 25; round++) {
      const name = `race-${round}`;
      const versions = ["1.0.0", "3.0.0", "2.0.0", "1.5.0", "2.5.0", "3.0.1", "0.9.0"];
      await Promise.all(versions.map((v, i) => (i % 2 ? a : b).raise(name, v)));
      expect(await a.get(name), name).toBe("3.0.1");
    }
  });

  it("goes on after a raise that failed, and reports the failure to its own caller only", async () => {
    const root = join(await tmpDir(), "registry");
    const floors = new VersionFloors(root);
    await floors.raise(NAME, "1.0.0");
    // A bad name makes the file path throw before anything is queued; a bad version fails in the
    // queue. Either way the next raise for the same name still runs.
    const bad = floors.raise(NAME, "not-a-version");
    const good = floors.raise(NAME, "2.0.0");
    await expect(bad).rejects.toThrow();
    await expect(good).resolves.toBeUndefined();
    expect(await floors.get(NAME)).toBe("2.0.0");
  });
});
