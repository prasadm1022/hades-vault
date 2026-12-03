import {
  mkdirSync,
  mkdtempSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { constants as C } from "node:fs";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openChecked, PathDeniedError, PathGuard } from "../src/index";
import { params } from "./fuzz-kit";

/**
 * HV-109: the path guard under random path strings and a workspace full of symlinks. The oracle is
 * independent of the guard: it asks the operating system (`realpath`) where an allowed path really
 * is. Whatever the guard lets through must be inside the real root, however it was spelt, and a
 * file opened through it must never be the one outside the root. Not covered: a directory swapped
 * for a symlink between the check and the open (the container sandbox is the answer, see the README).
 */

const SECRET = "outside-secret-content";
const INSIDE = "inside-content";

let base: string;
let root: string;
let realRoot: string;
let guard: PathGuard;
const linux = process.platform === "linux";

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "hv-fuzz-path-")));
  root = join(base, "root");
  const out = join(base, "outside");
  const evil = join(base, "root-evil"); // shares the root's name as a prefix
  for (const d of [root, join(root, "dir", "sub"), out, evil, join(root, "Ünï")])
    mkdirSync(d, { recursive: true });
  writeFileSync(join(root, "file.txt"), INSIDE);
  writeFileSync(join(root, "dir", "sub", "deep.txt"), INSIDE);
  writeFileSync(join(root, "Ünï", "f.txt"), INSIDE);
  writeFileSync(join(out, "secret.txt"), SECRET);
  writeFileSync(join(evil, "secret.txt"), SECRET);
  const ln = (target: string, name: string) => symlinkSync(target, join(root, name));
  ln("dir", "link-in"); // inside to inside
  ln("../outside", "link-out"); // a directory outside
  ln("../outside/secret.txt", "link-out-file"); // a file outside
  ln("..", "link-up");
  ln("/", "link-fs-root");
  ln("../nowhere", "dangling");
  ln("loop-b", "loop-a");
  ln("loop-a", "loop-b");
  ln("chain2", "chain1");
  ln("../outside", "chain2");
  ln(join(out, "secret.txt"), "abs-out");
  ln("../../../outside", join("dir", "sub", "escape").replace(`${root}/`, ""));
  ln("link-in", "link-to-link");
  ln(".", "self");
  ln("file.txt", "alias.txt");
  realRoot = realpathSync(root);
  guard = await PathGuard.create([root]);
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const NAMES = [
  "file.txt",
  "dir",
  "sub",
  "deep.txt",
  "link-in",
  "link-out",
  "link-out-file",
  "link-up",
  "link-fs-root",
  "dangling",
  "loop-a",
  "loop-b",
  "chain1",
  "chain2",
  "abs-out",
  "escape",
  "link-to-link",
  "self",
  "alias.txt",
  "secret.txt",
  "outside",
  "root",
  "root-evil",
  "..",
  ".",
  "...",
  "",
  " ",
  "FILE.TXT",
  "Dir",
  "DIR",
  "new-file",
  "Ünï",
  "Ün̈ï",
  "é",
  "é",
  "~",
  "$HOME",
  "%2e%2e",
  "..%2f",
  "..\\",
  ".\\",
  "a\0b",
  "a\nb",
  "CON",
  "NUL",
  "x".repeat(300),
  "‮",
  "​",
  ".git",
  "../outside",
];

const arbPath = (): fc.Arbitrary<string> =>
  fc
    .tuple(
      fc.constantFrom(
        "",
        "",
        "",
        root,
        base,
        "/",
        "/etc",
        "/proc/self",
        `${root}/`,
        `${root}/../`,
        "//",
        "./",
        "\\",
      ),
      fc.array(fc.constantFrom(...NAMES), { minLength: 1, maxLength: 7 }),
      fc.constantFrom("/", "/", "\\", "//", "/./"),
    )
    .map(([prefix, segs, sep]) => prefix + segs.join(sep));

/**
 * A walk through the workspace as it is: at each step one entry of the directory reached so far
 * (links included, and followed), or one of the odd names. So most cases name something that
 * exists, and the ways out through the links are tried often.
 */
const arbWalk = (): fc.Arbitrary<string> =>
  fc
    .tuple(
      fc.array(fc.tuple(fc.nat(1000), fc.boolean(), fc.constantFrom(...NAMES)), {
        minLength: 1,
        maxLength: 7,
      }),
      fc.constantFrom("", root),
    )
    .map(([steps, prefix]) => {
      let cur = root;
      const out: string[] = [];
      for (const [i, odd, name] of steps) {
        let entries: string[];
        try {
          entries = readdirSync(cur);
        } catch {
          entries = [];
        }
        const pick = odd || entries.length === 0 ? name : (entries[i % entries.length] as string);
        out.push(pick);
        try {
          cur = realpathSync(join(cur, pick));
        } catch {
          cur = root;
        }
      }
      return prefix + out.join("/");
    });

/** Where the operating system says the path is: the real location of its deepest existing part. */
function whereItReallyIs(p: string): string | undefined {
  let cur = isAbsolute(p) ? resolve(p) : resolve(root, p);
  const tail: string[] = [];
  for (let i = 0; i < 64; i++) {
    try {
      return join(realpathSync(cur), ...tail.reverse());
    } catch {
      tail.push(cur.slice(dirname(cur).length + 1));
      if (dirname(cur) === cur) return undefined;
      cur = dirname(cur);
    }
  }
  return undefined;
}

const inside = (real: string): boolean => {
  const rel = relative(realRoot, real);
  return rel === "" || (rel.split(sep)[0] !== ".." && !isAbsolute(rel));
};

describe("fuzz: the path guard keeps every path it allows inside the real root", () => {
  it("random paths: allowed only if the operating system agrees, refused with PathDeniedError otherwise", async () => {
    let allowed = 0;
    let refused = 0;
    await fc.assert(
      fc.asyncProperty(fc.oneof(arbPath(), arbWalk()), async (p) => {
        let res;
        try {
          res = await guard.resolve(p);
        } catch (e) {
          expect(e, `${JSON.stringify(p.slice(0, 60))}: ${String(e).slice(0, 80)}`).toBeInstanceOf(
            PathDeniedError,
          );
          refused++;
          return;
        }
        allowed++;
        expect(inside(res.real), `${JSON.stringify(p.slice(0, 60))} -> ${res.real}`).toBe(true);
        // The OS puts the (existing part of the) path where the guard says, and inside the root.
        const real = whereItReallyIs(p);
        expect(real, p).toBeDefined();
        expect(inside(real as string), `${JSON.stringify(p.slice(0, 60))} really is ${real}`).toBe(
          true,
        );
        if (res.exists) expect(realpathSync(res.real)).toBe(res.real);
        expect(res.rel.split("/").includes(".."), res.rel).toBe(false);
      }),
      params("path/resolve", 600, 5),
    );
    // Both outcomes happened, so the property is not passing on one kind of case.
    expect(allowed).toBeGreaterThan(40);
    expect(refused).toBeGreaterThan(200);
  });

  it("the guard refuses only what is a problem, or what it refuses on purpose", async () => {
    // It is stricter than the operating system on purpose: `..` even when it stays inside, control
    // characters, dangling and looping links, and a path through a file. Anything else it refuses
    // would be a plain safe path turned away, which this lists.
    const turnedAway: string[] = [];
    await fc.assert(
      fc.asyncProperty(fc.oneof(arbPath(), arbWalk()), async (p) => {
        try {
          await guard.resolve(p);
          return;
        } catch {
          // fall through
        }
        // eslint-disable-next-line no-control-regex
        if (p.split(/[\\/]/).includes("..") || /[\u0000-\u001f\u007f]/.test(p)) return;
        if (p.length === 0 || p.length > 4096) return;
        const real = whereItReallyIs(p);
        if (real === undefined || !inside(real)) return; // a real escape
        // Inside by the operating system's account, yet refused: only a link that does not resolve
        // or a step through something that is not a directory may explain it.
        const parts = (isAbsolute(p) ? p : join(root, p)).split(/[\\/]+/);
        let cur = "/";
        let explained = false;
        for (const [i, part] of parts.entries()) {
          cur = join(cur, part);
          if (Buffer.byteLength(part) > 255) explained = true; // the system refuses a name this long
          try {
            const st = statSync(cur);
            if (!st.isDirectory() && i < parts.length - 1) explained = true;
          } catch {
            try {
              lstatSync(cur);
              explained = true; // exists as a link but does not resolve (dangling or a loop)
            } catch {
              // simply does not exist
            }
          }
        }
        if (!explained) turnedAway.push(p);
      }),
      params("path/refusals", 500, 5),
    );
    expect(JSON.stringify(turnedAway.slice(0, 5))).toBe("[]");
  });

  it("a file opened through a resolved path is never the one outside", async () => {
    let opened = 0;
    await fc.assert(
      fc.asyncProperty(fc.oneof(arbPath(), arbWalk()), async (p) => {
        let real: string;
        try {
          real = (await guard.resolve(p)).real;
        } catch {
          return;
        }
        let fh;
        try {
          fh = await openChecked(guard, real, C.O_RDONLY);
        } catch (e) {
          // Directories, missing files and special files: refused or an ordinary error, nothing else.
          expect(
            e instanceof PathDeniedError || (e as NodeJS.ErrnoException).code !== undefined,
            String(e),
          ).toBe(true);
          return;
        }
        try {
          const text = (await fh.readFile("utf8")) as string;
          expect(text).not.toContain(SECRET);
          opened++;
        } finally {
          await fh.close();
        }
      }),
      params("path/open", 400, 5),
    );
    expect(opened).toBeGreaterThan(2);
  });

  it("the known ways out are refused, spelt every way the generator knows", async () => {
    const out = [
      "link-out/secret.txt",
      "link-out-file",
      "abs-out",
      "chain1/secret.txt",
      "dir/sub/escape/secret.txt",
      "link-up/outside/secret.txt",
      "link-fs-root/etc/passwd",
      "../outside/secret.txt",
      "../root-evil/secret.txt",
      `${base}/outside/secret.txt`,
      `${base}/root-evil/secret.txt`,
      "dangling",
      "loop-a/x",
    ];
    for (const p of out) {
      const spelt = isAbsolute(p)
        ? [p, `${p}/`, `${dirname(p)}//${p.slice(dirname(p).length + 1)}`]
        : [p, `./${p}`, `${root}/${p}`, `${root}//${p}`, `${root}/./${p}`, `${p}/`];
      // A backslash is a separator only where the platform says so; on POSIX it is part of a name,
      // so `link-out\\secret.txt` is one new name inside the root and goes nowhere.
      if (sep === "\\") spelt.push(p.replaceAll("/", sep));
      for (const s of spelt) {
        const r = await guard.resolve(s).then(
          (x) => `ALLOWED ${x.real}`,
          (e: unknown) => (e instanceof PathDeniedError ? "refused" : `other ${String(e)}`),
        );
        expect(r, s).toBe("refused");
      }
    }
    // and what is inside is allowed, so the refusals above are not "refuse everything"
    for (const p of [
      "file.txt",
      "dir/sub/deep.txt",
      "link-in/sub/deep.txt",
      "alias.txt",
      "self/file.txt",
      "new-file",
      "dir/new/dir/file",
    ]) {
      await expect(guard.resolve(p), p).resolves.toMatchObject({ root: realRoot });
    }
    expect(readFileSync(join(base, "outside", "secret.txt"), "utf8")).toBe(SECRET);
  });

  it.skipIf(!linux)(
    "roots that are not directories, are relative, or hold odd text are refused",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(
            fc.oneof(
              fc.string({ unit: "binary", maxLength: 40 }),
              fc.constantFrom(
                "",
                ".",
                "..",
                "relative/dir",
                "/does/not/exist",
                `${base}/root/file.txt`,
                "/\0",
              ),
            ),
            { maxLength: 3 },
          ),
          async (roots) => {
            try {
              const g = await PathGuard.create(roots);
              // Only a real directory, spelt absolutely, can become a root.
              for (const r of g.roots) expect(isAbsolute(r)).toBe(true);
            } catch (e) {
              expect(e).toBeInstanceOf(PathDeniedError);
            }
          },
        ),
        params("path/roots", 200, 2),
      );
    },
  );
});
