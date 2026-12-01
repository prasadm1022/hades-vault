/**
 * What a gate scenario is, and the small helpers they share. A scenario drives one `Rig`; the
 * harness then runs the same leak, event-stream and receipt-coverage checks on every one of
 * them, so a scenario only has to say what happens and what must hold for that case.
 */
import { strict as assert } from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Planted } from "./leaks";
import { GITHUB_HANDLE, type Rig, type RunRecord, type Turn } from "./rig";

export { assert };

export interface Scenario {
  id: string;
  title: string;
  /** Which of the ticket's leak classes or rules the scenario exercises. */
  covers: string[];
  /**
   * Set when the scenario documents a gap that exists today: the harness then requires the
   * leak scan to find something. When the gap is closed the scenario fails until this is
   * removed, so a fixed gap cannot stay on the list unnoticed. Known gaps are not counted
   * as clean scenarios.
   */
  knownGap?: string;
  run(rig: Rig): Promise<void>;
}

export const scenario = (
  id: string,
  title: string,
  covers: string[],
  run: Scenario["run"],
  knownGap?: string,
): Scenario => ({ id, title, covers, run, ...(knownGap ? { knownGap } : {}) });

// ---------------------------------------------------------------- model turns

export const say = (text: string): Turn => ({ text });
export const readFile = (path: string): Turn => ({
  toolUses: [{ name: "fs.read", input: { path } }],
});
export const fetchUrl = (
  url: string,
  o: { method?: string; auth?: boolean; body?: string; handle?: string } = {},
): Turn => ({
  toolUses: [
    {
      name: "net.fetch",
      input: {
        method: o.method ?? "GET",
        url,
        ...(o.body !== undefined ? { body: o.body } : {}),
        ...(o.auth === false
          ? {}
          : { auth: { handle: o.handle ?? GITHUB_HANDLE, scheme: "bearer" as const } }),
      },
    },
  ],
});

// ---------------------------------------------------------------- reading what happened

/** The text of every tool result the model was shown in the run's last request. */
export function toolResultsSeen(rec: RunRecord): string[] {
  const last = rec.requests.at(-1);
  return (last?.messages ?? [])
    .flatMap((m) => m.content)
    .flatMap((b) => (b.type === "tool_result" ? [b.content] : []));
}

export const allToolText = (rec: RunRecord): string => toolResultsSeen(rec).join("\n");

/** Tool results as the event stream recorded them. */
export function resultEvents(rec: RunRecord) {
  return rec.events.flatMap((e) => (e.type === "tool-result" ? [e] : []));
}

// ---------------------------------------------------------------- planting

export function writeWorkspaceFile(rig: Rig, rel: string, text: string): void {
  const p = join(rig.workspace, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
}

/** A secret the vault does not hold, so only the shape rules can catch it. */
export function plantUnheld(rig: Rig, name: string, value: string): Planted {
  const p = { name, value };
  rig.planted.push(p);
  return p;
}

/** The text a remote host was sent, for scenarios that must prove the credential went (or not). */
export const sentTo = (rig: Rig, host: string) =>
  rig.transport.requests.filter((r) => r.url.hostname === host);
