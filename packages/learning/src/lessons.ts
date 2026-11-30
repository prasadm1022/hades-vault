import {
  canonicalJson,
  sha256Hex,
  type AuditPort,
  type ClockPort,
  type IdPort,
} from "@hades/schemas";
import type { LessonCandidate, LessonSink } from "@hades/org";
import { LessonRecord } from "./records";
import { screenText } from "./screen";
import type { LearningStore } from "./store";
import { HOUR_MS, addMs, clip, type Scrub } from "./util";

/** Never more than this many lessons for one run, whoever writes them. */
export const MAX_LESSONS_PER_RUN = 3;
export const MAX_LESSON_CHARS = 400;
const DEFAULT_SETTLEMENT_HOURS = 24;

export interface LessonDraft {
  kind: LessonRecord["kind"];
  text: string;
  rootCause?: string | undefined;
}

/** What the book needs to know about the run a lesson came from. */
export interface LessonSource {
  /** The trace id, or a stand-in (`ticket:<id>`) for a retro lesson with no recorded run. */
  traceId: string;
  employeeId: string;
  taskType: string;
  tainted: boolean;
  taintSources?: string[];
  endedAt: string;
  /** The run touched trading tools, whatever its task type says. */
  usedTradingTools?: boolean;
}

export interface LessonBookDeps {
  store: LearningStore;
  clock: ClockPort;
  ids: IdPort;
  scrub: Scrub;
  audit?: AuditPort;
  /** When does a trade settle? Default: a day after the run ended. */
  resolveSettlement?: (s: {
    taskType: string;
    traceId: string;
    endedAt: string;
  }) => string | undefined;
  settlementHours?: number;
}

export const isTradingTask = (taskType: string, usedTradingTools = false): boolean =>
  usedTradingTools ||
  taskType.startsWith("treasury-trading.") ||
  /(^|[.-])trad(?:e|es|ing)([.-]|$)/.test(taskType);

const normalise = (t: string): string => t.replace(/\s+/g, " ").trim();

/**
 * Where lessons are written, capped and read back. Every lesson goes through the same door:
 * screened, de-duplicated, held when its run was tainted, locked until settlement when it is about
 * trading, and counted against the per-run cap of three. It also implements org's `LessonSink`, so
 * retro lessons land here too.
 */
export class LessonBook implements LessonSink {
  constructor(private readonly d: LessonBookDeps) {}

  /** Store what passes. Returns the lessons stored now (possibly none). */
  add(
    src: LessonSource,
    drafts: readonly LessonDraft[],
    source: LessonRecord["source"],
    dedupeKey?: string,
  ): LessonRecord[] {
    const { store } = this.d;
    const now = this.d.clock.now().toISOString();
    const out: LessonRecord[] = [];
    store.transaction(() => {
      let room = MAX_LESSONS_PER_RUN - store.lessons.list({ traceId: src.traceId }).length;
      for (const draft of drafts) {
        if (room <= 0) break;
        const text = normalise(draft.text);
        const screen = screenText(text, { scrub: this.d.scrub, maxChars: MAX_LESSON_CHARS });
        if (!screen.ok) {
          this.audit("learning.lesson.refused", src.traceId, { rules: screen.rules });
          continue;
        }
        const key =
          dedupeKey ?? sha256Hex(canonicalJson([src.employeeId, src.taskType, text.toLowerCase()]));
        if (store.lessons.list({ dedupeKey: key }).length > 0) continue;
        // A root cause is free text too: keep it only if it passes the same screen.
        const cause = draft.rootCause ? normalise(draft.rootCause) : undefined;
        const rootCause =
          cause && screenText(cause, { scrub: this.d.scrub, maxChars: MAX_LESSON_CHARS }).ok
            ? cause
            : undefined;
        const trading = isTradingTask(src.taskType, src.usedTradingTools);
        const unlocksAt = trading ? this.unlockTime(src) : undefined;
        const held = src.tainted;
        const rec = store.lessons.put(
          LessonRecord.parse({
            id: this.d.ids.next("lesson"),
            traceId: src.traceId,
            employeeId: src.employeeId,
            taskType: src.taskType,
            kind: draft.kind,
            text,
            ...(rootCause ? { rootCause } : {}),
            status: held ? "held" : "accepted",
            ...(held
              ? {
                  heldReason: clip(
                    `the run read content from outside the trust boundary (${(src.taintSources ?? []).join(", ") || "unknown source"}); a human must clear it`,
                    300,
                  ),
                }
              : {}),
            ...(unlocksAt ? { unlocksAt } : {}),
            createdAt: now,
            source,
            dedupeKey: key,
          }),
        );
        out.push(rec);
        room--;
      }
    });
    for (const l of out) {
      this.audit("learning.lesson.stored", src.traceId, {
        lessonId: l.id,
        status: l.status,
        ...(l.unlocksAt ? { unlocksAt: l.unlocksAt } : {}),
      });
    }
    return out;
  }

  /** Lessons a run may be shown: accepted (never held or rejected) and past their unlock time. */
  usable(q: { employeeId?: string; taskType?: string } = {}): LessonRecord[] {
    const now = this.d.clock.now().getTime();
    return this.d.store.lessons
      .list({
        status: "accepted",
        ...(q.employeeId ? { employeeId: q.employeeId } : {}),
        ...(q.taskType ? { taskType: q.taskType } : {}),
      })
      .filter((l) => !l.unlocksAt || Date.parse(l.unlocksAt) <= now)
      .sort((a, b) =>
        a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1,
      );
  }

  /** org's retro-lesson sink. At least once: the same key a second time stores nothing. */
  async queue(c: LessonCandidate): Promise<void> {
    const trace = c.runId ? this.d.store.traces.list({ runId: c.runId })[0] : undefined;
    this.add(
      {
        traceId: trace?.id ?? `ticket:${c.ticketId}`,
        employeeId: c.employeeId,
        taskType: c.taskType,
        // A tainted retro is held, and so is one whose recorded run was tainted.
        tainted: c.tainted || (trace?.tainted ?? false),
        taintSources: c.taintSources,
        endedAt: trace?.endedAt ?? c.at,
      },
      [{ kind: "pattern", text: c.text }],
      "retro",
      `retro:${c.key}`,
    );
  }

  private unlockTime(src: LessonSource): string {
    const asked = this.d.resolveSettlement?.({
      taskType: src.taskType,
      traceId: src.traceId,
      endedAt: src.endedAt,
    });
    // A settlement hook that answers with something earlier than the run's end does not unlock early.
    if (
      asked &&
      Number.isFinite(Date.parse(asked)) &&
      Date.parse(asked) >= Date.parse(src.endedAt)
    ) {
      return new Date(asked).toISOString();
    }
    return addMs(src.endedAt, (this.d.settlementHours ?? DEFAULT_SETTLEMENT_HOURS) * HOUR_MS);
  }

  private audit(action: string, subject: string, data: Record<string, unknown>): void {
    this.d.audit?.append({ actor: "learning", action, subject, data }).catch(() => undefined);
  }
}
