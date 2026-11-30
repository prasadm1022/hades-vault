import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EmbeddingProvider } from "../src/embedding";
import { MemoryError } from "../src/errors";
import { ftsQuery, taintOfHits } from "../src/graph";
import { MEMORY_MIGRATIONS, MemoryDb } from "../src/store";
import { PLANTED_SECRET, rig } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "hv-memory-"));
  dirs.push(d);
  return d;
};

describe("storage", () => {
  it("applies migrations once and keeps data across a reopen", async () => {
    const path = join(tmp(), "memory.db");
    const a = rig({ path });
    await a.graph.putDoc({ kind: "fact", text: "The staging server is called hermes." });
    expect(a.db.migrations()).toEqual(MEMORY_MIGRATIONS.map((m) => m.version));
    a.db.close();
    const b = rig({ path });
    expect(b.db.migrations()).toEqual(MEMORY_MIGRATIONS.map((m) => m.version));
    expect(b.graph.searchText("hermes")).toHaveLength(1);
    b.db.close();
  });

  it("rolls a failed transaction back, fts index included", async () => {
    const { db, graph } = rig();
    await graph.putDoc({ kind: "fact", text: "kept fact about apples" });
    expect(() =>
      db.transaction(() => {
        db.db.exec("DELETE FROM memory_docs");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(graph.searchText("apples")).toHaveLength(1);
  });
});

describe("full-text search", () => {
  it("ranks by relevance, with the title counting most, and stems words", async () => {
    const { graph } = rig();
    await graph.putDoc({
      id: "body",
      kind: "note",
      title: "Meeting notes",
      text: "We talked about the deploy pipeline and the release train.",
    });
    await graph.putDoc({
      id: "title",
      kind: "note",
      title: "Deploy pipeline",
      text: "Steps for shipping.",
    });
    await graph.putDoc({ id: "none", kind: "note", title: "Lunch", text: "Sandwiches on Friday." });
    const hits = graph.searchText("deploying pipelines");
    expect(hits.map((h) => h.doc.id)).toEqual(["title", "body"]);
    expect(hits.every((h) => h.via === "text" && h.score > 0)).toBe(true);
  });

  it("treats the query as plain words: operators, quotes and wildcards do nothing", async () => {
    const { graph } = rig();
    await graph.putDoc({ id: "d1", kind: "fact", text: "alpha beta gamma" });
    expect(ftsQuery('alpha" OR "x* NEAR(a b) title:secret -beta')).toBe(
      '"alpha" OR "or" OR "x" OR "near" OR "a" OR "b" OR "title" OR "secret" OR "beta"',
    );
    for (const q of [
      '"',
      "*",
      "alpha AND",
      "(",
      "title:alpha",
      "NEAR(",
      "'; DROP TABLE memory_docs; --",
      "\u0000",
    ]) {
      expect(() => graph.searchText(q)).not.toThrow();
    }
    expect(graph.searchText("")).toEqual([]);
    expect(graph.searchText("   ")).toEqual([]);
    expect(graph.stats().docs).toBe(1);
  });

  it("follows updates and deletes, and filters by kind", async () => {
    const { graph } = rig();
    await graph.putDoc({
      id: "d1",
      kind: "fact",
      owner: "emp_1",
      text: "pineapple pizza is controversial",
    });
    await graph.putDoc({ id: "d2", kind: "note", text: "pineapple inventory" });
    expect(
      graph
        .searchText("pineapple")
        .map((h) => h.doc.id)
        .sort(),
    ).toEqual(["d1", "d2"]);
    expect(graph.searchText("pineapple", { kinds: ["note"] }).map((h) => h.doc.id)).toEqual(["d2"]);
    await graph.putDoc({ id: "d1", kind: "fact", owner: "emp_1", text: "mango salsa is fine" });
    expect(graph.searchText("pineapple").map((h) => h.doc.id)).toEqual(["d2"]);
    expect(graph.searchText("mango")).toHaveLength(1);
    expect(graph.deleteDoc("d1", "emp_1")).toBe(true);
    expect(graph.searchText("mango")).toEqual([]);
    expect(graph.deleteDoc("nope", "emp_1")).toBe(false);
  });

  it("keeps private documents to their owner and lets only the owner change or delete them", async () => {
    const { graph } = rig();
    await graph.putDoc({
      id: "mine",
      kind: "note",
      scope: "private",
      owner: "emp_1",
      text: "my private plan for the review",
    });
    await graph.putDoc({ id: "ours", kind: "note", text: "the shared plan for the review" });
    const ids = (viewer?: string) =>
      graph
        .searchText("plan review", viewer ? { viewer } : {})
        .map((h) => h.doc.id)
        .sort();
    expect(ids("emp_1")).toEqual(["mine", "ours"]);
    expect(ids("emp_2")).toEqual(["ours"]);
    expect(ids()).toEqual(["ours"]);
    expect(graph.getDoc("mine", "emp_2")).toBeUndefined();
    expect(graph.getDoc("mine", "emp_1")?.text).toMatch(/private plan/);
    await expect(
      graph.putDoc({
        id: "mine",
        kind: "note",
        scope: "private",
        owner: "emp_2",
        text: "overwritten",
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(() => graph.deleteDoc("mine", "emp_2")).toThrow(MemoryError);
    await expect(
      graph.putDoc({ kind: "note", scope: "private", text: "no owner" }),
    ).rejects.toThrow(/needs an owner/);
  });

  it("refuses malformed documents", async () => {
    const { graph } = rig();
    await expect(graph.putDoc({ kind: "fact", text: "" })).rejects.toThrow();
    await expect(graph.putDoc({ kind: "fact", text: "x".repeat(20_001) })).rejects.toThrow();
    await expect(graph.putDoc({ kind: "diary" as never, text: "x" })).rejects.toThrow();
    await expect(graph.putDoc({ id: "bad id", kind: "fact", text: "x" })).rejects.toThrow();
    expect(graph.stats().docs).toBe(0);
  });
});

describe("vector search", () => {
  it("finds documents by shared words and word parts, with a brute-force cosine search", async () => {
    const { graph } = rig();
    await graph.putDoc({
      id: "deploy",
      kind: "note",
      text: "Script that deploys the staging server every night.",
    });
    await graph.putDoc({
      id: "budget",
      kind: "note",
      text: "Quarterly budget review for the sales team.",
    });
    const hits = await graph.searchVector("deploying staging servers");
    expect(hits[0]?.doc.id).toBe("deploy");
    expect(hits[0]?.via).toBe("vector");
    expect(hits.map((h) => h.score)).toEqual([...hits.map((h) => h.score)].sort((a, b) => b - a));
    expect(await graph.searchVector("")).toEqual([]);
  });

  it("works through any EmbeddingProvider, and ignores vectors from a different one until reindexed", async () => {
    const { db, clock, graph } = rig();
    await graph.putDoc({ id: "a", kind: "note", text: "alpha document" });
    // A second provider that puts everything about "alpha" on the first axis.
    const toy: EmbeddingProvider = {
      id: "toy-3",
      dims: 3,
      embed: async (ts) =>
        ts.map((t) => new Float32Array(t.includes("alpha") ? [1, 0, 0] : [0, 1, 0])),
    };
    const { KnowledgeGraph } = await import("../src/graph");
    const g2 = new KnowledgeGraph({
      db,
      clock,
      ids: { next: (p) => `${p}_x` },
      scrub: (t) => t,
      embedder: toy,
    });
    expect(await g2.searchVector("alpha")).toEqual([]);
    expect(await g2.reindex()).toBe(1);
    expect((await g2.searchVector("alpha")).map((h) => h.doc.id)).toEqual(["a"]);
    // A document has one vector: switching embedders replaces it, so the first graph must reindex to search again.
    expect(await graph.searchVector("alpha document")).toEqual([]);
    expect(await graph.reindex()).toBe(1);
    expect((await graph.searchVector("alpha document")).map((h) => h.doc.id)).toEqual(["a"]);
  });

  it("returns nothing from vector search without an embedder, but full text still works", async () => {
    const { graph } = rig({ embedder: null });
    await graph.putDoc({ kind: "fact", text: "plain text search still works" });
    expect(await graph.searchVector("plain")).toEqual([]);
    expect(graph.searchText("plain")).toHaveLength(1);
    expect(await graph.search("plain")).toHaveLength(1);
    expect(await graph.reindex()).toBe(0);
  });

  it("fuses both searches: a typo is found by vector alone, an exact word by both", async () => {
    const { graph } = rig();
    await graph.putDoc({
      id: "srv",
      kind: "fact",
      text: "The production server restarts at midnight.",
    });
    await graph.putDoc({ id: "other", kind: "fact", text: "Holiday calendar for the office." });
    const typo = await graph.search("servr restarts");
    expect(typo[0]).toMatchObject({ doc: { id: "srv" }, via: "both" });
    const onlyVec = await graph.search("servr");
    expect(onlyVec[0]).toMatchObject({ doc: { id: "srv" }, via: "vector" });
    const exact = await graph.search("server");
    expect(exact[0]).toMatchObject({ doc: { id: "srv" }, via: "both" });
    expect(exact.length).toBeLessThanOrEqual(10);
    expect(new Set(exact.map((h) => h.doc.id)).size).toBe(exact.length);
  });

  it("respects the viewer in vector search too", async () => {
    const { graph } = rig();
    await graph.putDoc({
      id: "p",
      kind: "note",
      scope: "private",
      owner: "emp_1",
      text: "secret staging plans",
    });
    expect((await graph.searchVector("staging plans", { viewer: "emp_2" })).length).toBe(0);
    expect((await graph.searchVector("staging plans", { viewer: "emp_1" })).length).toBe(1);
  });
});

describe("entities and relations", () => {
  it("makes one entity per kind and name, merging properties and aliases", () => {
    const { graph } = rig();
    const a = graph.upsertEntity({
      kind: "company",
      name: "Acme  Corp",
      aliases: ["ACME"],
      props: { city: "Oslo" },
    });
    const b = graph.upsertEntity({
      kind: "company",
      name: "acme corp",
      aliases: ["Acme Inc"],
      props: { size: 40 },
    });
    expect(b.id).toBe(a.id);
    expect(b.props).toEqual({ city: "Oslo", size: 40 });
    expect(b.aliases.sort()).toEqual(["acme", "acme inc"]);
    expect(graph.upsertEntity({ kind: "person", name: "Acme Corp" }).id).not.toBe(a.id);
    expect(graph.stats().entities).toBe(2);
  });

  it("looks entities up by name, alias and kind, exact matches first", () => {
    const { graph } = rig();
    const acme = graph.upsertEntity({
      kind: "company",
      name: "Acme",
      aliases: ["Acme Corporation"],
    });
    graph.upsertEntity({ kind: "company", name: "Acme Labs" });
    graph.upsertEntity({ kind: "person", name: "Ada Lovelace" });
    expect(graph.findEntities({ query: "acme" }).map((e) => e.name)).toEqual(["Acme", "Acme Labs"]);
    expect(graph.findEntities({ query: "corporation" })[0]?.id).toBe(acme.id);
    expect(graph.findEntities({ kind: "person" }).map((e) => e.name)).toEqual(["Ada Lovelace"]);
    expect(graph.findEntities({ query: "100%_" })).toEqual([]);
    expect(graph.findEntities().length).toBe(3);
    expect(graph.getEntity(acme.id)?.name).toBe("Acme");
    expect(graph.getEntity("ent_missing")).toBeUndefined();
  });

  it("stores relations, adds to a weight that is said again, and queries them by pattern", () => {
    const { graph } = rig();
    const ada = graph.upsertEntity({ kind: "person", name: "Ada" });
    const acme = graph.upsertEntity({ kind: "company", name: "Acme" });
    const bob = graph.upsertEntity({ kind: "person", name: "Bob" });
    graph.relate({ from: ada.id, to: acme.id, type: "works-at" });
    const again = graph.relate({ from: ada.id, to: acme.id, type: "works-at", weight: 2 });
    graph.relate({ from: bob.id, to: acme.id, type: "works-at" });
    graph.relate({ from: ada.id, to: bob.id, type: "manages" });
    expect(again.weight).toBe(3);
    expect(
      graph.relations({ type: "works-at" }).map((r) => [r.fromName, r.toName, r.weight]),
    ).toEqual([
      ["Ada", "Acme", 3],
      ["Bob", "Acme", 1],
    ]);
    expect(
      graph
        .relations({ from: ada.id })
        .map((r) => r.type)
        .sort(),
    ).toEqual(["manages", "works-at"]);
    expect(graph.relations({ to: acme.id })).toHaveLength(2);
    expect(() => graph.relate({ from: ada.id, to: "ent_missing", type: "knows" })).toThrow(
      /does not exist/,
    );
    expect(() => graph.relate({ from: ada.id, to: bob.id, type: "Not Valid" })).toThrow();
    expect(() => graph.relate({ from: ada.id, to: bob.id, type: "knows", weight: 0 })).toThrow();
  });

  it("walks neighbours by direction, type and depth, nearest first, each once", () => {
    const { graph } = rig();
    const e = (name: string) => graph.upsertEntity({ kind: "thing", name });
    const [a, b, c, d] = [e("a"), e("b"), e("c"), e("d")] as const;
    graph.relate({ from: a.id, to: b.id, type: "next" });
    graph.relate({ from: b.id, to: c.id, type: "next" });
    graph.relate({ from: c.id, to: d.id, type: "next" });
    graph.relate({ from: c.id, to: a.id, type: "back" });
    const names = (ns: ReturnType<typeof graph.neighbors>) =>
      ns.map((n) => `${n.entity.name}@${n.depth}${n.direction === "out" ? ">" : "<"}`);
    expect(names(graph.neighbors(a.id, { direction: "out" }))).toEqual(["b@1>"]);
    expect(names(graph.neighbors(a.id, { direction: "out", depth: 3 }))).toEqual([
      "b@1>",
      "c@2>",
      "d@3>",
    ]);
    expect(names(graph.neighbors(a.id, { direction: "in" }))).toEqual(["c@1<"]);
    expect(names(graph.neighbors(a.id, { depth: 2 })).sort()).toEqual(
      ["b@1>", "c@1<", "d@2>"].sort(),
    );
    expect(names(graph.neighbors(a.id, { direction: "out", type: "back", depth: 3 }))).toEqual([]);
    expect(graph.neighbors(a.id, { depth: 9 }).every((n) => n.depth <= 3)).toBe(true);
    expect(graph.neighbors(a.id, { limit: 1 })).toHaveLength(1);
    expect(graph.neighbors("ent_missing")).toEqual([]);
  });

  it("hides private entities, and the relations to them, from other viewers", () => {
    const { graph } = rig();
    const pub = graph.upsertEntity({ kind: "person", name: "Ada" });
    const priv = graph.upsertEntity({
      kind: "idea",
      name: "Project Nightjar",
      scope: "private",
      owner: "emp_1",
    });
    graph.relate({ from: pub.id, to: priv.id, type: "knows" });
    expect(graph.neighbors(pub.id, { viewer: "emp_1" })).toHaveLength(1);
    expect(graph.neighbors(pub.id, { viewer: "emp_2" })).toEqual([]);
    expect(graph.relations({ viewer: "emp_2" })).toEqual([]);
    expect(graph.findEntities({ query: "nightjar", viewer: "emp_2" })).toEqual([]);
    expect(graph.findEntities({ query: "nightjar", viewer: "emp_1" })).toHaveLength(1);
    expect(() =>
      graph.upsertEntity({
        kind: "idea",
        name: "Project Nightjar",
        scope: "private",
        owner: "emp_2",
      }),
    ).toThrow(/belongs to someone else/);
  });

  it("ties facts to the entities they are about", async () => {
    const { graph } = rig();
    const acme = graph.upsertEntity({ kind: "company", name: "Acme" });
    const f1 = await graph.addFact({
      text: "Acme renewed its contract in November.",
      entities: [acme.id],
    });
    await graph.addFact({
      text: "Acme prefers invoices by email.",
      entities: [acme.id],
      scope: "private",
      owner: "emp_1",
    });
    await graph.addFact({ text: "Unrelated fact about lunch." });
    expect(graph.factsAbout(acme.id).map((d) => d.id)).toEqual([f1.id]);
    expect(graph.factsAbout(acme.id, { viewer: "emp_1" })).toHaveLength(2);
    expect(f1.kind).toBe("fact");
    // An unknown entity refuses the whole fact: nothing half-stored.
    await expect(graph.addFact({ text: "Ghost fact", entities: ["ent_missing"] })).rejects.toThrow(
      /does not exist/,
    );
    expect(graph.searchText("ghost")).toEqual([]);
  });
});

describe("taint", () => {
  it("flags what came from outside the trust boundary and never clears the flag", async () => {
    const { graph } = rig();
    await graph.putDoc({
      id: "web",
      kind: "fact",
      text: "Acme says it is hiring.",
      taint: { tainted: true, sources: ["web:acme.example"] },
    });
    await graph.putDoc({ id: "own", kind: "fact", text: "Acme is a customer." });
    const hits = graph.searchText("acme");
    expect(hits.find((h) => h.doc.id === "web")?.doc.taint).toEqual({
      tainted: true,
      sources: ["web:acme.example"],
    });
    expect(hits.find((h) => h.doc.id === "own")?.doc.taint).toEqual({
      tainted: false,
      sources: [],
    });
    expect(taintOfHits(hits)).toEqual({ tainted: true, sources: ["web:acme.example"] });
    expect(taintOfHits(hits.filter((h) => h.doc.id === "own")).tainted).toBe(false);
    // Rewriting the document from a clean source does not wash it.
    await graph.putDoc({
      id: "web",
      kind: "fact",
      text: "Acme says it is hiring a lot.",
      taint: { tainted: false },
    });
    expect(graph.getDoc("web")?.taint.tainted).toBe(true);
    const ent = graph.upsertEntity({
      kind: "company",
      name: "Acme",
      taint: { tainted: true, sources: ["web:x.example"] },
    });
    expect(graph.upsertEntity({ kind: "company", name: "Acme" }).taint).toEqual(ent.taint);
    const other = graph.upsertEntity({ kind: "company", name: "Other" });
    expect(
      graph.relate({
        from: ent.id,
        to: other.id,
        type: "knows",
        taint: { tainted: true, sources: ["web:y.example"] },
      }).taint.tainted,
    ).toBe(true);
    expect(graph.neighbors(ent.id)[0]?.relation.taint.tainted).toBe(true);
  });
});

describe("scrubbing", () => {
  it("keeps a planted secret out of the database file, the index and every query result", async () => {
    const dir = tmp();
    const { db, graph } = rig({ path: join(dir, "memory.db") });
    const ent = graph.upsertEntity({
      kind: "service",
      name: `api ${PLANTED_SECRET}`,
      aliases: [PLANTED_SECRET],
      props: { token: PLANTED_SECRET },
    });
    const other = graph.upsertEntity({ kind: "service", name: "db" });
    graph.relate({
      from: ent.id,
      to: other.id,
      type: "uses",
      taint: { tainted: true, sources: [`web:x.example/?k=${PLANTED_SECRET}`] },
    });
    await graph.putDoc({
      kind: "fact",
      title: PLANTED_SECRET,
      text: `The key is ${PLANTED_SECRET}`,
      tags: [PLANTED_SECRET],
      meta: { note: PLANTED_SECRET },
      entityIds: [ent.id],
      taint: { tainted: true, sources: [PLANTED_SECRET] },
    });
    db.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    let bytes = "";
    for (const f of readdirSync(dir)) bytes += readFileSync(join(dir, f)).toString("latin1");
    expect(bytes).toContain("[REDACTED]");
    expect(bytes).not.toContain(PLANTED_SECRET);
    const again = rig({ path: join(dir, "memory.db") });
    expect(JSON.stringify(await again.graph.search("key"))).not.toContain(PLANTED_SECRET);
    expect(JSON.stringify(again.graph.findEntities())).not.toContain(PLANTED_SECRET);
    again.db.close();
  });
});
