import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { PERMISSIVE_LICENSES, loadAllPacks, type LoadedPack } from "../src/index";

/**
 * The Operations pack ships no imported skill, so no AWS skill and no Apache-2.0 notice yet. This
 * pins the rule an import has to meet the day one is added: a skill that records where it came from
 * has a matching `ORIGIN.json` (same url and commit) in a `third_party` folder, a permissive
 * license, and the upstream license or notice file beside it. CI's license check enforces the same
 * for the folder itself; this ties a skill to the folder.
 */
let packs: LoadedPack[];
beforeAll(async () => {
  packs = await loadAllPacks();
});

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const NOTICE_FILES = ["LICENSE", "LICENCE", "COPYING", "NOTICE"];

interface Origin {
  dir: string;
  url: string;
  commit?: string;
  license: string;
}

/** Every `ORIGIN.json` in a folder of the root `third_party` or of a package's own `third_party`. */
function origins(): Origin[] {
  const bases = [join(ROOT, "third_party")];
  const pkgs = join(ROOT, "packages");
  for (const p of readdirSync(pkgs)) bases.push(join(pkgs, p, "third_party"));
  const out: Origin[] = [];
  for (const base of bases.filter((b) => existsSync(b))) {
    for (const name of readdirSync(base)) {
      const file = join(base, name, "ORIGIN.json");
      if (!existsSync(file)) continue;
      const j = JSON.parse(readFileSync(file, "utf8")) as Partial<Origin>;
      out.push({
        dir: join(base, name),
        url: j.url ?? "",
        license: j.license ?? "",
        ...(j.commit ? { commit: j.commit } : {}),
      });
    }
  }
  return out;
}

describe("imported skills carry their notices", () => {
  it("every skill that records an origin has a matching ORIGIN.json, a permissive license and the upstream notice", () => {
    const known = origins();
    for (const p of packs) {
      for (const s of p.skills) {
        const m = s.skill.manifest;
        if (!m.origin) continue;
        const match = known.find((o) => o.url === m.origin?.url && o.commit === m.origin?.commit);
        expect(
          match,
          `${m.name} records an origin with no ORIGIN.json in a third_party folder`,
        ).toBeDefined();
        expect(PERMISSIVE_LICENSES, `${m.name} origin license`).toContain(match!.license);
        const notices = NOTICE_FILES.filter((f) => existsSync(join(match!.dir, f)));
        expect(notices.length, `${m.name} has no upstream license or notice file`).toBeGreaterThan(
          0,
        );
        if (match!.license === "Apache-2.0") {
          expect(notices, `${m.name}: Apache-2.0 needs its NOTICE kept`).toContain("NOTICE");
        }
      }
    }
  });

  it("the pack that ships today declares what it is: written fresh, one license, no origin", () => {
    const ops = packs.find((p) => p.manifest.id === "ops")!;
    for (const s of ops.skills) {
      expect(s.skill.manifest.license).toBe("MIT");
      expect(s.skill.manifest.origin, s.skill.manifest.name).toBeUndefined();
    }
  });
});
