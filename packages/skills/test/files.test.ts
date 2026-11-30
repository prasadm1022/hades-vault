import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  computeContentHash,
  contentHashOfDir,
  DEFAULT_LIMITS,
  loadSkillDir,
  loadSkillFromFiles,
  readSkillFiles,
  SIGNATURE_FILE,
  SkillError,
} from "../src";
import { fileSet, skillMd, tmpDir, writeSkillDir } from "./helpers";

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof SkillError) return e.code;
    throw e;
  }
  return "no error";
}

const BASE = {
  "SKILL.md": skillMd(),
  "scripts/run.sh": "#!/bin/sh\necho hi\n",
  "references/notes.md": "notes\n",
};

describe("content hash", () => {
  it("is stable and pinned to a golden value", () => {
    const h = computeContentHash(fileSet(BASE));
    expect(h).toMatch(/^[a-f0-9]{64}$/);
    expect(computeContentHash(fileSet(BASE))).toBe(h);
    // If this changes, every signature ever made over a content hash is invalidated.
    expect(h).toBe("bf795fc2c7f004bcb0849562e935c8e5a2c41e3d5bcab6e9c0cf143d228b2f0f");
  });

  it("does not depend on the order files are supplied in", () => {
    const files = fileSet(BASE);
    const h = computeContentHash(files);
    expect(computeContentHash([...files].reverse())).toBe(h);
    fc.assert(
      fc.property(fc.shuffledSubarray(files, { minLength: files.length }), (shuffled) => {
        expect(computeContentHash(shuffled)).toBe(h);
      }),
    );
  });

  it("excludes only the signature file", () => {
    const h = computeContentHash(fileSet(BASE));
    const withSig = fileSet({ ...BASE, [SIGNATURE_FILE]: '{"anything":1}' });
    expect(computeContentHash(withSig)).toBe(h);
    const otherSig = fileSet({ ...BASE, [SIGNATURE_FILE]: "different" });
    expect(computeContentHash(otherSig)).toBe(h);
    // A file that merely looks similar is covered.
    expect(computeContentHash(fileSet({ ...BASE, "sub/SKILL.sig.json": "x" }))).not.toBe(h);
  });

  it("changes when any byte of any file changes", () => {
    const h = computeContentHash(fileSet(BASE));
    for (const path of Object.keys(BASE)) {
      const files = fileSet(BASE).map((f) => {
        if (f.path !== path) return f;
        const bytes = new Uint8Array(f.bytes);
        bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
        return { path: f.path, bytes };
      });
      expect(computeContentHash(files), path).not.toBe(h);
    }
  });

  it("changes on rename, addition, removal and swapped contents", () => {
    const h = computeContentHash(fileSet(BASE));
    const { "scripts/run.sh": run, ...rest } = BASE;
    expect(computeContentHash(fileSet({ ...rest, "scripts/run2.sh": run }))).not.toBe(h);
    expect(computeContentHash(fileSet({ ...BASE, "extra.txt": "" }))).not.toBe(h);
    expect(computeContentHash(fileSet(rest))).not.toBe(h);
    expect(
      computeContentHash(
        fileSet({
          ...BASE,
          "scripts/run.sh": BASE["references/notes.md"],
          "references/notes.md": BASE["scripts/run.sh"],
        }),
      ),
    ).not.toBe(h);
  });

  it("cannot be forged by moving bytes between a path and its content", () => {
    // Listing is path plus hash of bytes, so "ab" + "c" cannot collide with "a" + "bc".
    const a = computeContentHash(fileSet({ ab: "c" }));
    const b = computeContentHash(fileSet({ a: "bc" }));
    expect(a).not.toBe(b);
  });

  it("refuses duplicate and unsafe paths", () => {
    const f = (path: string) => [{ path, bytes: new Uint8Array() }];
    expect(() => computeContentHash([...f("a"), ...f("a")])).toThrow(SkillError);
    for (const bad of ["../x", "a/../b", "/abs", "a//b", "a\\b", "", "./a", "a/"]) {
      expect(() => computeContentHash(f(bad)), bad).toThrow(SkillError);
    }
  });
});

describe("reading a skill directory", () => {
  it("reads every file with POSIX relative paths, sorted", async () => {
    const dir = await writeSkillDir(BASE);
    const files = await readSkillFiles(dir);
    expect(files.map((f) => f.path)).toEqual(["SKILL.md", "references/notes.md", "scripts/run.sh"]);
  });

  it("loads a skill and agrees with the in-memory hash", async () => {
    const dir = await writeSkillDir(BASE);
    const loaded = await loadSkillDir(dir);
    expect(loaded.manifest.name).toBe("demo-skill");
    expect(loaded.contentHash).toBe(computeContentHash(fileSet(BASE)));
    expect(await contentHashOfDir(dir)).toBe(loaded.contentHash);
    expect(loadSkillFromFiles(fileSet(BASE)).contentHash).toBe(loaded.contentHash);
  });

  it("detects tampering on disk", async () => {
    const dir = await writeSkillDir(BASE);
    const before = await contentHashOfDir(dir);
    await writeFile(join(dir, "scripts/run.sh"), "#!/bin/sh\necho pwned\n");
    expect(await contentHashOfDir(dir)).not.toBe(before);
  });

  it("requires SKILL.md at the root and valid UTF-8 in it", async () => {
    const noMd = await writeSkillDir({ "docs/SKILL.md": skillMd() });
    expect(await codeOf(loadSkillDir(noMd))).toBe("missing-skill-md");
    const bad = await writeSkillDir({ "SKILL.md": new Uint8Array([0x2d, 0x2d, 0x2d, 0xff, 0xfe]) });
    expect(await codeOf(loadSkillDir(bad))).toBe("bad-front-matter");
  });

  it("refuses a missing directory and a file in place of a directory", async () => {
    const root = await tmpDir();
    expect(await codeOf(readSkillFiles(join(root, "nope")))).toBe("not-found");
    await writeFile(join(root, "file"), "x");
    expect(await codeOf(readSkillFiles(join(root, "file")))).toBe("not-found");
  });

  describe("symlinks", () => {
    it("refuses a symlinked file, even one that points at a secret outside the skill", async () => {
      const dir = await writeSkillDir(BASE);
      const outside = join(await tmpDir(), "secret.txt");
      await writeFile(outside, "TOP SECRET");
      await symlink(outside, join(dir, "references/link.md"));
      expect(await codeOf(readSkillFiles(dir))).toBe("symlink-refused");
    });

    it("refuses a symlinked directory and a dangling symlink", async () => {
      const dir = await writeSkillDir(BASE);
      await symlink(await tmpDir(), join(dir, "linked-dir"));
      expect(await codeOf(readSkillFiles(dir))).toBe("symlink-refused");
      const dir2 = await writeSkillDir(BASE);
      await symlink("/nonexistent/target", join(dir2, "dangling"));
      expect(await codeOf(readSkillFiles(dir2))).toBe("symlink-refused");
    });

    it("refuses a skill directory that is itself a symlink", async () => {
      const real = await writeSkillDir(BASE);
      const root = await tmpDir();
      await symlink(real, join(root, "alias"));
      expect(await codeOf(readSkillFiles(join(root, "alias")))).toBe("symlink-refused");
    });
  });

  describe("limits", () => {
    it("enforces the per-file size", async () => {
      const dir = await writeSkillDir({ ...BASE, "big.bin": new Uint8Array(301) });
      expect(await codeOf(readSkillFiles(dir, { ...DEFAULT_LIMITS, maxFileBytes: 300 }))).toBe(
        "file-too-large",
      );
      expect(await readSkillFiles(dir, { ...DEFAULT_LIMITS, maxFileBytes: 301 })).toHaveLength(4);
    });

    it("enforces the total size", async () => {
      const dir = await writeSkillDir({ a: new Uint8Array(60), b: new Uint8Array(60) });
      const limits = { ...DEFAULT_LIMITS, maxFileBytes: 100, maxTotalBytes: 100 };
      expect(await codeOf(readSkillFiles(dir, limits))).toBe("skill-too-large");
    });

    it("enforces the file count and depth", async () => {
      const dir = await writeSkillDir({ a: "1", b: "2", c: "3" });
      expect(await codeOf(readSkillFiles(dir, { ...DEFAULT_LIMITS, maxFiles: 2 }))).toBe(
        "too-many-files",
      );
      const deep = await writeSkillDir({ "a/b/c/d/e.txt": "x" });
      expect(await codeOf(readSkillFiles(deep, { ...DEFAULT_LIMITS, maxDepth: 2 }))).toBe(
        "bad-path",
      );
    });

    it("refuses file names that mean different things on different systems", async () => {
      const dir = await writeSkillDir(BASE);
      await writeFile(join(dir, "back\\slash"), "x");
      expect(await codeOf(readSkillFiles(dir))).toBe("bad-path");
    });

    it("includes hidden files and empty directories do not matter", async () => {
      const dir = await writeSkillDir({ ...BASE, ".hidden": "x" });
      await mkdir(join(dir, "empty-dir"));
      const files = await readSkillFiles(dir);
      expect(files.map((f) => f.path)).toContain(".hidden");
      expect(files.some((f) => f.path.startsWith("empty-dir"))).toBe(false);
    });
  });
});
