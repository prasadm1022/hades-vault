import { sha256Hex, type AuditPort, type ClockPort, type IdPort, type Taint } from "@hades/schemas";
import type { CompleteFn } from "@hades/skills";
import type { EvalBoard } from "./evalboard";
import { noteSubject } from "./evalboard";
import { fail } from "./errors";
import { NoteState, NoteVersion } from "./records";
import { screenText } from "./screen";
import type { LearningStore } from "./store";
import { rateAtLeast, type Scrub } from "./util";

/*
 * HV-077: strategy notes, the advice an employee keeps for a task type ("check the config before
 * the build"). They steer later runs, so they get the same screening as a skill and one more gate:
 *
 *   1. taint        a note built from a tainted run, or from a lesson that is held, is refused
 *   2. screen       the scanner and the advice rules (no URLs, no talk of widening hands, no skipping a gate, no secrets)
 *   3. golden set   the note, used as the employee's context, must pass the task type's golden cases
 *                   and must not score worse than the version that is live
 *
 * Versions are kept, a rollback restores the previous live one, and a live note is screened again,
 * and checked against its hash, every time it is read for use.
 */

const MAX_NOTE_CHARS = 4000;
const WITHHELD = "[withheld: the text failed screening]";

export interface StrategyDeps {
  store: LearningStore;
  board: EvalBoard;
  clock: ClockPort;
  ids: IdPort;
  scrub: Scrub;
  audit?: AuditPort;
  /** Golden cases needed before a note can go live. Default 5. */
  minGolden?: number;
  /** Golden pass rate needed, in basis points. Default 8000. */
  goldenBp?: number;
}

export interface Proposal {
  employeeId: string;
  taskType: string;
  text: string;
  /** Lessons the note was written from; each must be accepted (never held). */
  sourceLessonIds?: string[];
  /** Taint of whatever the note was written from. */
  taint?: Taint;
  /** The model the golden cases run through. */
  complete: CompleteFn;
  model?: string;
}

export interface ProposalResult {
  version: NoteVersion;
  live: boolean;
}

const idOf = (employeeId: string, taskType: string): string => `${employeeId}:${taskType}`;

export class StrategyNotes {
  private readonly minGolden: number;
  private readonly goldenBp: number;

  constructor(private readonly d: StrategyDeps) {
    this.minGolden = d.minGolden ?? 5;
    this.goldenBp = d.goldenBp ?? 8000;
  }

  /** Screen a proposed note and, if it passes, test it on the golden set and make it live. */
  async propose(p: Proposal): Promise<ProposalResult> {
    const { store } = this.d;
    const state = store.noteStates.get(idOf(p.employeeId, p.taskType)) ?? {
      id: idOf(p.employeeId, p.taskType),
      employeeId: p.employeeId,
      taskType: p.taskType,
      live: 0,
      history: [],
      latest: 0,
    };
    const version = state.latest + 1;
    const reasons: string[] = [];
    const screen = screenText(p.text, {
      scrub: this.d.scrub,
      maxChars: MAX_NOTE_CHARS,
      multiline: true,
    });
    // A note that fails the screen is never kept as text: it may hold what the scrubber exists to remove.
    const keepText = screen.ok;

    if (p.taint?.tainted)
      reasons.push(
        `the note was written from content outside the trust boundary (${p.taint.sources.join(", ") || "unknown source"})`,
      );
    for (const id of p.sourceLessonIds ?? []) {
      const lesson = store.lessons.get(id);
      if (!lesson) reasons.push(`lesson ${id} does not exist`);
      else if (lesson.status !== "accepted")
        reasons.push(`lesson ${id} is ${lesson.status}, not accepted`);
      else if (lesson.employeeId !== p.employeeId || lesson.taskType !== p.taskType)
        reasons.push(`lesson ${id} is for another employee or task type`);
    }
    if (!screen.ok) reasons.push(`failed screening: ${screen.rules.join(", ")}`);

    let golden: NoteVersion["golden"];
    if (reasons.length === 0) {
      const cases = this.d.board.cases(p.taskType, { golden: true });
      if (cases.length < this.minGolden) {
        reasons.push(
          `only ${cases.length} golden cases for ${p.taskType}; ${this.minGolden} are needed before a note can go live`,
        );
      } else {
        const run = await this.d.board.run({
          taskType: p.taskType,
          subject: noteSubject(p.employeeId, p.taskType, version),
          employeeId: p.employeeId,
          kind: "golden",
          goldenOnly: true,
          brain: { name: "strategy-notes", version: "0.0.0", body: p.text },
          complete: p.complete,
          ...(p.model ? { model: p.model } : {}),
        });
        golden = { total: run.score.total, passed: run.score.passed };
        if (!rateAtLeast(golden.passed, golden.total, this.goldenBp)) {
          reasons.push(
            `golden pass rate ${golden.passed}/${golden.total} is below ${this.goldenBp / 100}%`,
          );
        }
        const current = state.live
          ? store.notes.get(`${idOf(p.employeeId, p.taskType)}:${state.live}`)
          : undefined;
        if (
          current?.golden &&
          golden.passed * current.golden.total < current.golden.passed * golden.total
        ) {
          reasons.push(
            `golden pass rate ${golden.passed}/${golden.total} is worse than the live version's ${current.golden.passed}/${current.golden.total}`,
          );
        }
      }
    }

    const live = reasons.length === 0;
    const now = this.d.clock.now().toISOString();
    const rec = store.transaction(() => {
      if (live && state.live) {
        const prev = store.notes.require(`${state.id}:${state.live}`);
        store.notes.put({ ...prev, status: "superseded" });
      }
      const created = store.notes.put(
        NoteVersion.parse({
          id: `${state.id}:${version}`,
          employeeId: p.employeeId,
          taskType: p.taskType,
          version,
          text: keepText ? p.text : WITHHELD,
          contentHash: sha256Hex(keepText ? p.text : WITHHELD),
          status: live ? "live" : "rejected",
          reasons,
          ...(golden ? { golden } : {}),
          sourceLessonIds: p.sourceLessonIds ?? [],
          createdAt: now,
        }),
      );
      store.noteStates.put(
        NoteState.parse({
          ...state,
          latest: version,
          live: live ? version : state.live,
          history: live ? [...state.history, version] : state.history,
        }),
      );
      return created;
    });
    this.audit(live ? "learning.notes.live" : "learning.notes.rejected", rec.id, { reasons });
    return { version: rec, live };
  }

  /**
   * The live note, if it is still fit for use: its text must match its hash and pass the screen
   * again. A note that does not is not used, and the run goes ahead without it.
   */
  current(employeeId: string, taskType: string): NoteVersion | undefined {
    const state = this.d.store.noteStates.get(idOf(employeeId, taskType));
    if (!state?.live) return undefined;
    const note = this.d.store.notes.get(`${state.id}:${state.live}`);
    if (!note || note.status !== "live") return undefined;
    const intact = sha256Hex(note.text) === note.contentHash;
    const clean = screenText(note.text, {
      scrub: this.d.scrub,
      maxChars: MAX_NOTE_CHARS,
      multiline: true,
    }).ok;
    if (!intact || !clean) {
      this.audit("learning.notes.unusable", note.id, { intact, clean });
      return undefined;
    }
    return note;
  }

  versions(employeeId: string, taskType: string): NoteVersion[] {
    return this.d.store.notes.list({ employeeId, taskType }).sort((a, b) => a.version - b.version);
  }

  /** Put the previous live version back. The note that was live is marked rolled back and stays on record. */
  rollback(
    employeeId: string,
    taskType: string,
    by: string,
    reason: string,
  ): NoteVersion | undefined {
    const { store } = this.d;
    const state = store.noteStates.get(idOf(employeeId, taskType));
    if (!state?.live)
      return fail("not-found", `no live strategy note for ${employeeId} / ${taskType}`);
    const history = state.history.slice(0, -1);
    const restoreTo = history.at(-1);
    const out = store.transaction(() => {
      const cur = store.notes.require(`${state.id}:${state.live}`);
      store.notes.put({
        ...cur,
        status: "rolled-back",
        reasons: [...cur.reasons, `rolled back by ${by}: ${reason}`],
      });
      let restored: NoteVersion | undefined;
      if (restoreTo) {
        const prev = store.notes.require(`${state.id}:${restoreTo}`);
        restored = store.notes.put({ ...prev, status: "live" });
      }
      store.noteStates.put({ ...state, live: restoreTo ?? 0, history });
      return restored;
    });
    this.audit("learning.notes.rolledback", `${state.id}:${state.live}`, {
      by,
      restored: restoreTo ?? 0,
    });
    return out;
  }

  private audit(action: string, subject: string, data: Record<string, unknown>): void {
    this.d.audit?.append({ actor: "learning", action, subject, data }).catch(() => undefined);
  }
}
