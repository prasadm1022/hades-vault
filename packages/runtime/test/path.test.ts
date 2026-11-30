/**
 * HV-036: the path-escape suite. Every filesystem tool resolves paths through `PathGuard`; these
 * tests try the classic ways out of a workspace: `..`, absolute paths, prefix lookalikes, symlinks
 * (file, directory, chain, loop, dangling), case tricks on other filesystems, special files and a
 * swap between check and open.
 */
import { constants as C, mkdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, sep } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  PathDeniedError,
  PathGuard,
  nodePathFs,
  openChecked,
  probeCaseInsensitive,
  type PathFs,
} from "../src/index";
import { useTempTree } from "./tool-helpers";

const tree = useTempTree();
const denied = (p: Promise<unknown>, re?: RegExp) =>
  p.then(
    () => {
      throw new Error("expected the path to be refused");
    },
    (e: unknown) => {
      expect(e).toBeInstanceOf(PathDeniedError);
      if (re) expect((e as Error).message).toMatch(re);
    },
  );

describe("PathGuard: what is allowed", () => {
  it("resolves relative, absolute, root and not-yet-existing paths inside a root", async () => {
    const { root } = tree({ "a/b.txt": "x" });
    const g = await PathGuard.create([root]);
    expect(await g.resolve("a/b.txt")).toEqual({
      real: join(root, "a/b.txt"),
      root,
      rel: "a/b.txt",
      exists: true,
    });
    expect((await g.resolve(join(root, "a/b.txt"))).rel).toBe("a/b.txt");
    expect(await g.resolve(root)).toMatchObject({ rel: "", exists: true });
    expect(await g.resolve("a/new/deeper/file.txt")).toMatchObject({
      real: join(root, "a/new/deeper/file.txt"),
      rel: "a/new/deeper/file.txt",
      exists: false,
    });
    expect((await g.resolve("./a/./b.txt")).rel).toBe("a/b.txt");
  });

  it("follows a symlink that stays inside the root", async () => {
    const { root } = tree({ "real/f.txt": "x" }, { alias: "real" });
    const g = await PathGuard.create([root]);
    expect((await g.resolve("alias/f.txt")).rel).toBe("real/f.txt");
  });

  it("works through a symlinked root, using the real path from then on", async () => {
    const { base, root } = tree({ "f.txt": "x" });
    const viaLink = join(base, "rootlink");
    symlinkSync(root, viaLink);
    const g = await PathGuard.create([viaLink]);
    expect(g.roots).toEqual([root]);
    expect((await g.resolve(join(viaLink, "f.txt"))).real).toBe(join(root, "f.txt"));
  });

  it("serves several roots, resolving relative paths from the first", async () => {
    const a = tree({ "x.txt": "a" });
    const b = tree({ "y.txt": "b" });
    const g = await PathGuard.create([a.root, b.root]);
    expect((await g.resolve("x.txt")).root).toBe(a.root);
    expect((await g.resolve(join(b.root, "y.txt"))).root).toBe(b.root);
    await denied(
      g.resolve("y.txt").then((r) => (r.exists ? r : Promise.reject(new PathDeniedError("x")))),
    );
    expect(g.contains(join(b.root, "y.txt"))).toBe(true);
    expect(g.contains(join(a.base, "outside", "secret.txt"))).toBe(false);
  });
});

describe("PathGuard: ways out that are refused", () => {
  it("refuses '..' anywhere, with either separator, even when it would stay inside", async () => {
    const { root } = tree({ "a/b.txt": "x" });
    const g = await PathGuard.create([root]);
    for (const p of [
      "..",
      "../outside/secret.txt",
      "a/../b.txt",
      "a/../../outside/secret.txt",
      "a\\..\\b.txt",
      `${root}/a/../a/b.txt`,
      `${root}/../root/a/b.txt`,
      "a/b.txt/..",
    ])
      await denied(g.resolve(p), /'\.\.'/);
  });

  it("allows names that merely contain dots", async () => {
    const { root } = tree({ "..hidden": "x", "a..b": "y", "...": "z" });
    const g = await PathGuard.create([root]);
    for (const p of ["..hidden", "a..b", "..."]) expect((await g.resolve(p)).exists).toBe(true);
  });

  it("refuses absolute paths outside every root", async () => {
    const { root, outside } = tree();
    const g = await PathGuard.create([root]);
    for (const p of [join(outside, "secret.txt"), "/etc/passwd", "/", outside, join(root, "..")])
      await denied(g.resolve(p));
  });

  it("is not fooled by a sibling directory that shares the root's name as a prefix", async () => {
    const { base, root } = tree();
    const lookalike = `${root}-evil`; // e.g. /tmp/x/root-evil next to /tmp/x/root
    mkdirSync(lookalike);
    writeFileSync(join(lookalike, "f.txt"), "evil");
    const g = await PathGuard.create([root]);
    await denied(g.resolve(join(lookalike, "f.txt")), /outside the allowed roots/);
    await denied(g.resolve(`${root}-evil/new.txt`), /outside the allowed roots/);
    expect(g.contains(join(base, "root-evil", "f.txt"))).toBe(false);
  });

  it("refuses a symlink to a file outside, and a symlink to a directory outside", async () => {
    const { root } = tree({}, { "leak.txt": "$OUTSIDE/secret.txt", dirleak: "$OUTSIDE" });
    const g = await PathGuard.create([root]);
    await denied(g.resolve("leak.txt"), /outside the allowed roots/);
    await denied(g.resolve("dirleak"), /outside the allowed roots/);
    await denied(g.resolve("dirleak/secret.txt"), /outside the allowed roots/);
    // The tail does not exist yet: the walk-up still lands outside, so creating through the link fails.
    await denied(g.resolve("dirleak/new/file.txt"), /outside the allowed roots/);
  });

  it("follows a chain of links and still catches the one that leaves", async () => {
    const { root } = tree({ "ok/f.txt": "x" }, { l1: "l2", l2: "l3", l3: "$OUTSIDE" });
    const g = await PathGuard.create([root]);
    await denied(g.resolve("l1/secret.txt"), /outside the allowed roots/);
  });

  it("refuses a dangling link, so a write cannot create the file at its target", async () => {
    const { root, outside } = tree(
      {},
      { dangling: "$OUTSIDE/not-there-yet.txt", "inside-dangling": "nowhere" },
    );
    const g = await PathGuard.create([root]);
    await denied(g.resolve("dangling"), /dangling symbolic link/);
    await denied(g.resolve("inside-dangling"), /dangling symbolic link/);
    await denied(g.resolve("dangling/more"), /dangling|not a directory|resolved/);
    expect(() =>
      execFileSync("test", ["!", "-e", join(outside, "not-there-yet.txt")]),
    ).not.toThrow();
  });

  it("refuses a symbolic link loop", async () => {
    const { root } = tree({}, { a: "b", b: "a" });
    const g = await PathGuard.create([root]);
    await denied(g.resolve("a"), /loop/);
  });

  it("refuses a path that goes through a file as if it were a directory", async () => {
    const { root } = tree({ "f.txt": "x" });
    const g = await PathGuard.create([root]);
    await denied(g.resolve("f.txt/inner"), /not a directory/);
  });

  it("refuses empty, non-string, overlong and control-character paths", async () => {
    const { root } = tree();
    const g = await PathGuard.create([root]);
    for (const p of [
      "",
      undefined,
      null,
      5,
      {},
      ["a"],
      "x".repeat(5000),
      "a\0b",
      "a\nb",
      "a\u001bb",
      "a\u007fb",
    ])
      await denied(g.resolve(p));
  });

  it("refuses to be built without usable roots", async () => {
    const { root } = tree({ "f.txt": "x" });
    await denied(PathGuard.create(undefined), /no filesystem roots/);
    await denied(PathGuard.create([]), /no filesystem roots/);
    await denied(PathGuard.create(["relative/dir"]), /not an absolute path/);
    await denied(PathGuard.create([`${root}\0`]), /not an absolute path/);
    await denied(PathGuard.create([join(root, "does-not-exist")]), /does not exist/);
    await denied(PathGuard.create([42 as never]), /not an absolute path/);
  });

  it("never lets a random path leave the root (property)", async () => {
    const { root } = tree(
      { "a/b/c.txt": "x", "top.txt": "y" },
      { out: "$OUTSIDE", up: "..", self: ".", abs: "/" },
    );
    const g = await PathGuard.create([root]);
    const seg = fc.constantFrom(
      ".",
      "..",
      "a",
      "b",
      "c.txt",
      "out",
      "up",
      "self",
      "abs",
      "missing",
      "",
      "...",
      "A",
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(seg, { minLength: 1, maxLength: 7 }),
        fc.constantFrom("/", "\\"),
        fc.boolean(),
        async (parts, sepCh, absolute) => {
          const p = (absolute ? root + sepCh : "") + parts.join(sepCh);
          try {
            const r = await g.resolve(p);
            expect(r.real === root || r.real.startsWith(root + sep)).toBe(true);
            expect(g.contains(r.real)).toBe(true);
          } catch (e) {
            expect(e).toBeInstanceOf(PathDeniedError);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("PathGuard: case and Unicode tricks depend on the filesystem", () => {
  /** A tiny in-memory filesystem. `insensitive` makes lookups fold case like macOS and Windows. */
  function fakeFs(canonical: string[], insensitive: boolean): PathFs {
    const fold = (s: string) => (insensitive ? s.normalize("NFC").toLowerCase() : s);
    const find = (p: string) => {
      const i = canonical.findIndex((c) => fold(c) === fold(p));
      return i === -1 ? undefined : { path: canonical[i] as string, ino: i + 1 };
    };
    const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return {
      realpath: async (p) => {
        const f = find(p);
        if (!f) throw enoent();
        return f.path;
      },
      lstat: async (p) => {
        const f = find(p);
        if (!f) throw enoent();
        return { dev: 1, ino: f.ino, isSymbolicLink: () => false };
      },
      stat: async (p) => {
        const f = find(p);
        if (!f) throw enoent();
        return { dev: 1, ino: f.ino, isSymbolicLink: () => false };
      },
    };
  }
  const TREE = ["/", "/work", "/work/Proj", "/work/Proj/File.txt"];

  it("detects a case-insensitive filesystem by probing the same inode under a swapped name", async () => {
    expect(await probeCaseInsensitive("/work/Proj", fakeFs(TREE, true))).toBe(true);
    expect(await probeCaseInsensitive("/work/Proj", fakeFs(TREE, false))).toBe(false);
  });

  it("on a case-insensitive filesystem, a differently cased spelling of the same place is inside", async () => {
    const g = await PathGuard.create(["/work/Proj"], fakeFs(TREE, true));
    expect((await g.resolve("/WORK/proj/FILE.TXT")).rel).toBe("File.txt");
    expect((await g.resolve("/work/PROJ/new.txt")).exists).toBe(false);
    await denied(g.resolve("/work/ProjX/File.txt"));
    await denied(g.resolve("/WORK/other"));
  });

  it("on a case-sensitive filesystem, a differently cased path is a different place and is refused", async () => {
    // /WORK/PROJ is a real, attacker-owned directory that is not the granted root.
    const fs = fakeFs([...TREE, "/WORK", "/WORK/PROJ", "/WORK/PROJ/File.txt"], false);
    const g = await PathGuard.create(["/work/Proj"], fs);
    await denied(g.resolve("/WORK/PROJ/File.txt"), /outside the allowed roots/);
    await denied(g.resolve("/work/proj/File.txt"), /outside the allowed roots/);
    expect((await g.resolve("/work/Proj/File.txt")).exists).toBe(true);
  });

  it("probes with real stat on this machine without throwing, whatever it answers", async () => {
    const { root } = tree();
    expect(typeof (await probeCaseInsensitive(root, nodePathFs))).toBe("boolean");
  });
});

describe("openChecked: files only, and no following a swapped link", () => {
  it("opens a regular file inside the roots", async () => {
    const { root } = tree({ "f.txt": "hello" });
    const g = await PathGuard.create([root]);
    const fh = await openChecked(g, join(root, "f.txt"), C.O_RDONLY);
    expect(await fh.readFile("utf8")).toBe("hello");
    await fh.close();
  });

  it("refuses a directory", async () => {
    const { root } = tree({ "d/f.txt": "x" });
    const g = await PathGuard.create([root]);
    await denied(openChecked(g, join(root, "d"), C.O_RDONLY), /not a regular file/);
  });

  it("refuses a named pipe without hanging", async () => {
    const { root } = tree();
    const fifo = join(root, "pipe");
    execFileSync("mkfifo", [fifo]);
    const g = await PathGuard.create([root]);
    await denied(openChecked(g, fifo, C.O_RDONLY), /not a regular file/);
  });

  it("refuses a device file", async () => {
    const { root } = tree({}, { dev: "/dev/null" });
    const g = await PathGuard.create([root]);
    // The link is outside the roots, so resolve refuses it first; opening /dev/null directly is refused too.
    await denied(g.resolve("dev"));
    await denied(openChecked(g, "/dev/null", C.O_RDONLY), /not a regular file|outside/);
  });

  it("refuses a file swapped for a symlink between the check and the open", async () => {
    const { root, outside } = tree({ "f.txt": "inside" });
    const g = await PathGuard.create([root]);
    const checked = (await g.resolve("f.txt")).real; // the check passes...
    rmSync(checked);
    symlinkSync(join(outside, "secret.txt"), checked); // ...then the attacker swaps in a link
    await expect(openChecked(g, checked, C.O_RDONLY)).rejects.toMatchObject({ code: "ELOOP" });
  });

  it("refuses to open a real path that is outside the roots even if the caller skipped resolve", async () => {
    const { root, outside } = tree();
    const g = await PathGuard.create([root]);
    await denied(
      openChecked(g, join(outside, "secret.txt"), C.O_RDONLY),
      /outside the allowed roots/,
    );
  });
});
