import { it } from "vitest";
import { FakeClock } from "../src/fakes";
import { CompanyRig } from "../src/company";
import { makeBooks } from "../src/p4-books";
import { driveThreeDepartments } from "../src/p4-goal";
import { verifyWorld } from "../src/gate-p2";

for (const mode of ["override", "stands"] as const) {
  it(`smoke ${mode}`, async () => {
    const holder: { books?: ReturnType<typeof makeBooks> } = {};
    const clock = new FakeClock(Date.parse("2026-11-09T09:00:00.000Z"));
    holder.books = makeBooks(clock);
    const w = await CompanyRig.create({
      clock,
      packs: ["software-development", "security", "finance"],
      tools: holder.books.tools,
    });
    try {
      const r = await driveThreeDepartments(w, holder.books, mode);
      const v = await verifyWorld(w);
      (await import("node:fs")).writeFileSync("/tmp/claude-0/-home-user-hades-vault/3a37d19b-6363-5b7b-bc0b-e4d379c5ce11/scratchpad/p4-"+mode+".json", JSON.stringify({ r, v: v.problems, effects: w.effects.map((e) => e.tool), bad: w.events.events.filter((e) => e.type === "tool-result" && e.status !== "ok").map((e) => JSON.stringify(e).slice(0, 500)), deny: w.rig.auditEntries().filter((e) => e.action === "gateway.deny" || e.action === "gateway.needs-approval").map((e) => JSON.stringify(e.data).slice(0, 400)), hist: w.store.sopRuns.list ? w.store.sopRuns.list().map((s) => ({ t: s.ticketId, status: s.status, h: s.history.map((h) => `${h.stage}:${h.outcome}:${h.summary.slice(0, 160)}`) })) : "no list", entries: holder.books.ledger.entries().length, packs: holder.books.packs.map((p) => p.checks.map((c) => `${c.id}:${c.ok}`)) }, null, 1));
    } finally {
      await w.close();
    }
  }, 60000);
}
