import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SopDefinition, SopRegistry } from "@hades/org";
import { Keyring, SkillLibrary, SkillRegistry } from "@hades/skills";
import { afterEach, describe, expect, it } from "vitest";
import { AesGcmCipher, TraceArchive } from "../src/archive";
import { Distiller, candidateFiles } from "../src/distiller";
import { TraceRecorder } from "../src/recorder";
import { createMemoryStore } from "../src/store";
import { KEY, fakeClock, fakeIds, makeScrub, recordRun } from "./helpers";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function distilled() {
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
  const distiller = new Distiller({ store, archive, clock, ids, scrub });
  for (let n = 1; n <= 3; n++) {
    for (const [e, tools] of [
      [`emp_${n}`, ["fs.read", "fs.edit"]],
      [`emp_${n + 3}`, ["exec.run", "git.commit"]],
    ] as const) {
      recordRun(recorder, store, {
        employeeId: e,
        ticketId: `tk_${n}`,
        tools: tools.map((tool) => ({ tool })),
      });
    }
  }
  return { store, created: distiller.distill().created };
}

describe("candidates against the real skills package", () => {
  it("installs a distilled skill into quarantine, where its grant layer is empty", async () => {
    const { created } = distilled();
    const skill = created.find((c) => c.kind === "skill")!;
    const root = await mkdtemp(join(tmpdir(), "hv-learning-reg-"));
    dirs.push(root);
    const src = join(root, "src");
    await mkdir(src);
    for (const f of candidateFiles(skill)) await writeFile(join(src, f.path), f.bytes);

    const registry = new SkillRegistry({ root: join(root, "skills"), keyring: new Keyring() });
    const installed = await registry.install(src, "quarantine");
    expect(installed).toMatchObject({
      name: skill.name,
      level: "quarantine",
      contentHash: skill.contentHash,
    });

    const library = await SkillLibrary.fromRegistry(registry);
    expect(library.grantLayerFor([skill.name])).toEqual([]);
    const body = await library.load(skill.name);
    expect(body.untrusted).toBe(true);
  });

  it("produces SOP data that org's SopDefinition and SopRegistry accept", () => {
    const { created } = distilled();
    const sops = created.filter((c) => c.kind === "sop");
    expect(sops.length).toBeGreaterThan(0);
    for (const s of sops) {
      expect(() => SopDefinition.parse(s.sop)).not.toThrow();
      expect(() => new SopRegistry([s.sop])).not.toThrow();
    }
  });
});
