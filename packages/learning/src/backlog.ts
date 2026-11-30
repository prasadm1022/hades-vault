import {
  canonicalJson,
  sha256Hex,
  type AuditPort,
  type ClockPort,
  type IdPort,
} from "@hades/schemas";
import { z } from "zod";
import { fail } from "./errors";
import { screenText } from "./screen";
import type { LearningStore } from "./store";
import { DAY_MS, clip, isoWeekKey, type Scrub } from "./util";

/*
 * HV-079: low-risk work to build run volume. The learning plane needs many runs of ordinary tasks
 * before an employee can graduate, so this drafts small tickets on the user's own repositories: lint
 * fixes, missing tests, dependency bumps. A draft can only ask to read the repository and to open a
 * draft pull request. It never asks for a reserved class and never asks to merge, publish or deploy,
 * so even a hijacked generator cannot draft anything that needs an approval card. A weekly cap bounds
 * the volume. Drafts are goals for the CEO's console, not started work.
 */

export const BACKLOG_KINDS = ["lint-fix", "add-tests", "dependency-bump"] as const;
export type BacklogKind = (typeof BACKLOG_KINDS)[number];

/** The only action classes a backlog draft may carry: read the repo, edit a working copy, open a draft PR. */
export const BACKLOG_CLASSES = ["read", "write-local", "write-external"] as const;

const TASKS: Record<BacklogKind, string> = {
  "lint-fix": "software-development.lint-fix",
  "add-tests": "software-development.add-tests",
  "dependency-bump": "software-development.dependency-bump",
};

const VERB: Record<BacklogKind, string> = {
  "lint-fix": "Fix lint findings in",
  "add-tests": "Add tests for",
  "dependency-bump": "Bump the dependency",
};

export interface RepoFinding {
  kind: BacklogKind;
  /** A path or package name. Constrained to a plain charset; anything else drops the finding. */
  target: string;
  /** One line from the tool that found it. Screened before it is used. */
  detail: string;
}

/** A read-only look at one repository (a linter run, a coverage report, an outdated list). Its output is untrusted. */
export interface RepoScanner {
  scan(repo: string, kinds: readonly BacklogKind[]): Promise<RepoFinding[]>;
}

export interface BacklogDraft {
  repo: string;
  kind: BacklogKind;
  target: string;
  title: string;
  description: string;
  department: "software-development";
  taskType: string;
  actionClasses: ("read" | "write-local" | "write-external")[];
  deliver: "draft-pr";
  acceptance: string[];
  key: string;
}

export interface BacklogDeps {
  store: LearningStore;
  clock: ClockPort;
  ids: IdPort;
  scrub: Scrub;
  scanner: RepoScanner;
  /** The user's own repositories (`owner/name`). Nothing else is scanned. */
  repos: readonly string[];
  kinds?: readonly BacklogKind[];
  /** Drafts per ISO week across all repositories. Default 10. */
  weeklyCap?: number;
  /** The same finding is not drafted again for this many days. Default 28. */
  dedupeDays?: number;
  audit?: AuditPort;
}

export interface BacklogResult {
  drafts: BacklogDraft[];
  /** Findings that did not fit under this week's cap; they come back next week. */
  deferred: number;
  /** Findings dropped, by reason. */
  dropped: Record<string, number>;
}

const Repo = z.string().regex(/^[A-Za-z0-9_.-]{1,60}\/[A-Za-z0-9_.-]{1,100}$/);
const Target = z.string().regex(/^[A-Za-z0-9._@/:+-]{1,120}$/);

export class BacklogGenerator {
  private readonly repos: string[];
  private readonly kinds: BacklogKind[];
  private readonly cap: number;
  private readonly dedupeMs: number;

  constructor(private readonly d: BacklogDeps) {
    this.repos = d.repos.map((r) => Repo.parse(r));
    this.kinds = [...(d.kinds ?? BACKLOG_KINDS)].filter((k) =>
      (BACKLOG_KINDS as readonly string[]).includes(k),
    );
    this.cap = d.weeklyCap ?? 10;
    if (!Number.isInteger(this.cap) || this.cap < 0)
      fail("invalid-input", "weeklyCap must be a non-negative integer");
    this.dedupeMs = (d.dedupeDays ?? 28) * DAY_MS;
  }

  async generate(): Promise<BacklogResult> {
    const { store } = this.d;
    const now = this.d.clock.now();
    const week = isoWeekKey(now);
    const dropped: Record<string, number> = {};
    const drop = (why: string): void => {
      dropped[why] = (dropped[why] ?? 0) + 1;
    };

    // Scan each repository, then take findings round-robin so one noisy repository cannot use the whole cap.
    const perRepo: BacklogDraft[][] = [];
    for (const repo of this.repos) {
      let found: RepoFinding[] = [];
      try {
        found = await this.d.scanner.scan(repo, this.kinds);
      } catch {
        drop("scan-failed");
        continue;
      }
      const drafts: BacklogDraft[] = [];
      for (const f of found) {
        const draft = this.draftOf(repo, f, drop);
        if (draft) drafts.push(draft);
      }
      perRepo.push(drafts);
    }
    const ordered: BacklogDraft[] = [];
    for (let i = 0; perRepo.some((l) => i < l.length); i++)
      for (const l of perRepo) if (l[i]) ordered.push(l[i] as BacklogDraft);

    const out: BacklogDraft[] = [];
    let deferred = 0;
    store.transaction(() => {
      let room = this.cap - store.backlog.list({ week }).length;
      const recent = store.backlog
        .list()
        .filter((r) => Date.parse(r.createdAt) > now.getTime() - this.dedupeMs);
      const seen = new Set(recent.map((r) => r.key));
      for (const draft of ordered) {
        if (seen.has(draft.key)) {
          drop("duplicate");
          continue;
        }
        if (room <= 0) {
          deferred++;
          continue;
        }
        store.backlog.put({
          id: this.d.ids.next("bk"),
          week,
          repo: draft.repo,
          kind: draft.kind,
          target: draft.target,
          key: draft.key,
          createdAt: now.toISOString(),
        });
        seen.add(draft.key);
        out.push(draft);
        room--;
      }
    });
    if (out.length > 0) {
      this.d.audit
        ?.append({
          actor: "learning",
          action: "learning.backlog.generated",
          subject: week,
          data: { drafts: out.length, deferred },
        })
        .catch(() => undefined);
    }
    return { drafts: out, deferred, dropped };
  }

  /** The text of the goal a draft becomes in the console. */
  static goalText(d: BacklogDraft): string {
    return `${d.title}. ${d.description}`;
  }

  private draftOf(
    repo: string,
    f: RepoFinding,
    drop: (why: string) => void,
  ): BacklogDraft | undefined {
    if (!this.kinds.includes(f.kind)) {
      drop("kind");
      return undefined;
    }
    if (!Target.safeParse(f.target).success) {
      drop("target");
      return undefined;
    }
    // The tool's own wording is data from outside: only a clean, short line is kept, and only as a note.
    const detail = clip(f.detail.replace(/\s+/g, " ").trim(), 160);
    const screen = detail ? screenText(detail, { scrub: this.d.scrub, maxChars: 160 }) : undefined;
    if (screen?.rules.includes("secret")) {
      drop("secret");
      return undefined;
    }
    const detailOk = screen?.ok ?? false;
    const title = `${VERB[f.kind]} ${f.target} in ${repo}`;
    const description =
      `Work on a branch of ${repo} and open a draft pull request for review. Do not merge, publish or deploy anything. ` +
      (detailOk ? `Finding: ${detail}. ` : "") +
      "Keep the change small and run the repository's own checks before asking for review.";
    if (!detailOk && detail) drop("detail-omitted");
    return {
      repo,
      kind: f.kind,
      target: f.target,
      title,
      description,
      department: "software-development",
      taskType: TASKS[f.kind],
      actionClasses: [...BACKLOG_CLASSES],
      deliver: "draft-pr",
      acceptance: [
        "A draft pull request is open and links this ticket.",
        "The repository's own checks pass.",
        "Nothing was merged, published or deployed.",
      ],
      key: sha256Hex(canonicalJson({ repo, kind: f.kind, target: f.target })),
    };
  }
}
