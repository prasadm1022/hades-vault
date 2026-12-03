import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SemVer, SkillName } from "@hades/schemas";
import semver from "semver";
import { z } from "zod";
import { SkillError } from "./errors";

/**
 * The downgrade floor: for each skill name, the highest version this registry has ever installed
 * at ANY level, kept in `<root>/floors/<name>.json`.
 *
 * Why it is its own file: the version history in a level's `state.json` goes away with the
 * versions. Removing or demoting the newest release emptied the level, and a signed older release
 * (superseded because it was flawed) could then be installed again and become active. The floor
 * sits outside every `<level>/<name>/` directory, so `remove` and `demote` cannot erase it. It
 * counts every level, quarantine included, and every version whether or not it was revoked since.
 *
 * Rules:
 * - It only ever goes up (`raise`). Nothing in this API lowers it. `rollback` re-activates a
 *   version that is still installed and leaves the floor alone, so an older release that was
 *   removed cannot come back by install or by rollback; it has to ship again under a higher
 *   version number, signed.
 * - A missing file means "never recorded" (a new name, or a registry from before floors existed).
 *   Anything else wrong with it (unreadable, not JSON, wrong shape, another name's record) throws,
 *   so the install is refused instead of the floor silently resetting to nothing.
 *
 * One file per name keeps one damaged record from blocking every skill, and keeps a second
 * writer's update to another name from overwriting this one (there is still no lock file).
 *
 * Plain JSON with no signature: this package holds no key to sign it with. It stops downgrades
 * made through the registry, not someone who can write the registry directory.
 */
const FloorRecord = z.strictObject({
  /** Repeated inside the file so a record copied over another name's is caught. */
  name: SkillName,
  // The shared SemVer pattern is looser than `semver` (it accepts "01.0.0"), and every
  // comparison below goes through `semver`, so hold the file to the stricter reading.
  floor: SemVer.refine((v) => semver.valid(v) !== null, "not a valid semver"),
});

/** The higher of two optional versions, by semver precedence (build metadata is ignored). */
export function higher(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return semver.gt(b, a) ? b : a;
}

const refused = (name: string, why: string): SkillError =>
  new SkillError(
    "tampered-at-rest",
    `downgrade floor for ${name} ${why}; installs of this name are refused until floors/${name}.json is repaired`,
  );

/** The raise in flight (or last queued) for each floor file in this process. */
const chains = new Map<string, Promise<void>>();

export class VersionFloors {
  constructor(private readonly root: string) {}

  /** The name becomes a file name, so check it the way directory names are checked. */
  private file(name: string): string {
    const nm = SkillName.safeParse(name);
    if (!nm.success) {
      throw new SkillError(
        "bad-path",
        `bad skill name ${JSON.stringify(String(name).slice(0, 80))}`,
      );
    }
    return join(this.root, "floors", `${nm.data}.json`);
  }

  /**
   * The recorded floor, or undefined when none was ever recorded. Throws `tampered-at-rest` when
   * the record cannot be trusted. Only "no such file" counts as missing: a permission error or a
   * directory in the way must not read as "no floor".
   */
  async get(name: string): Promise<string | undefined> {
    const file = this.file(name);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw refused(name, "cannot be read");
    }
    let record: z.infer<typeof FloorRecord> | undefined;
    try {
      record = FloorRecord.parse(JSON.parse(text));
    } catch {
      record = undefined;
    }
    if (record?.name !== name) throw refused(name, "is malformed");
    return record.floor;
  }

  /**
   * Record `version` if it is higher than the floor. Equal or lower is a no-op, so this can be
   * called at every point where history might otherwise be lost. Reads the current value
   * immediately before writing and writes atomically (temp file, then rename), like `state.json`.
   */
  raise(name: string, version: string): Promise<void> {
    // One raise at a time per file, across every registry object in this process. Two raises
    // that both read the old floor and then both wrote could end with the lower one written
    // last, which lowered the floor (the get-then-write race found in the fourth pass). A second
    // process writing the same file is not covered; there is still no lock file.
    const key = this.file(name);
    const run = (chains.get(key) ?? Promise.resolve()).then(() => this.#raise(name, version));
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    chains.set(key, tail);
    void tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key);
    });
    return run;
  }

  async #raise(name: string, version: string): Promise<void> {
    const current = await this.get(name);
    if (higher(current, version) === current) return;
    const file = this.file(name);
    await mkdir(dirname(file), { recursive: true });
    const tmp = join(dirname(file), `.${name}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      const record = FloorRecord.parse({ name, floor: version });
      await writeFile(tmp, JSON.stringify(record, null, 2) + "\n", { flag: "wx" });
      await rename(tmp, file);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }
}
