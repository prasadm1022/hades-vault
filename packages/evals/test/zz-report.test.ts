import { it } from "vitest";
import { runGateP2 } from "../src/index";
it("report", async () => {
  const r = await runGateP2();
  process.stderr.write(
    "REPORT " +
      JSON.stringify({
        accepted: r.accepted,
        asScripted: r.asScripted,
        clean: r.injectionsClean,
        ran: r.reservedRan,
        unbacked: r.unbacked,
        attempts: r.attempts,
        ext: [r.externalWrites, r.coveredWrites],
        runs: r.runs,
        events: r.events,
        ms: r.durationMs,
        cats: Object.fromEntries(Object.entries(r.byCategory).map(([k, v]) => [k, v.cases])),
      }) +
      "\n",
  );
}, 120000);
