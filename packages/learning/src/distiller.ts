import {
  DepartmentId,
  SkillManifest,
  canonicalJson,
  sha256Hex,
  type AuditPort,
  type ClockPort,
  type IdPort,
  type Trace,
} from "@hades/schemas";
import {
  ScanPolicy,
  computeContentHash,
  frontMatterLineCount,
  loadSkillFromFiles,
  scanSkill,
  serializeSkillMd,
  type SkillFile,
} from "@hades/skills";
import type { TraceArchive } from "./archive";
import { CandidateRecord, type TraceRecord } from "./records";
import { screenText } from "./screen";
import type { LearningStore } from "./store";
import { failsScrubber, sequenceSimilarity, stepSignature, uniq, clip, type Scrub } from "./util";

/*
 * HV-072: three or more similar successes become a candidate skill; a repeated flow that crosses
 * people becomes a candidate SOP. Both start in quarantine and neither can hold a grant.
 *
 * "Similar" means the same task type and a similar step signature: the tool names of the run in
 * order, with repeats collapsed, compared by longest common subsequence. Only runs that may be
 * learned from are read: a success, not tainted, not withheld by the terms gate, whose whole body
 * still passes the scrubber, and that is not a held-out case (so a candidate is never graded on
 * the runs it was written from).
 */

export interface DistillerDeps {
  store: LearningStore;
  archive: TraceArchive;
  clock: ClockPort;
  ids: IdPort;
  scrub: Scrub;
  audit?: AuditPort;
  /** Runs needed before a pattern is a candidate. Default 3. */
  minCluster?: number;
  /** Signature similarity in [0, 1] to join a cluster. Default 0.7. */
  similarity?: number;
  /** Runs with fewer distinct tool steps are too thin to learn from. Default 2. */
  minSteps?: number;
}

export interface DistillResult {
  created: CandidateRecord[];
  /** Traces left out and why (for the operator; never contains trace text). */
  excluded: { traceId: string; reason: string }[];
  /** Clusters that were big enough but did not become a candidate, by reason. */
  skipped: Record<string, number>;
}

interface Loaded {
  rec: TraceRecord;
  trace: Trace;
  signature: string[];
}

const slug = (taskType: string): string =>
  taskType.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** Greedy clustering against each cluster's first member, in time order, so the result is deterministic. */
function cluster<T>(
  items: readonly T[],
  sig: (t: T) => readonly string[],
  threshold: number,
): T[][] {
  const groups: { seed: readonly string[]; members: T[] }[] = [];
  for (const it of items) {
    const s = sig(it);
    const g = groups.find((x) => sequenceSimilarity(x.seed, s) >= threshold);
    if (g) g.members.push(it);
    else groups.push({ seed: s, members: [it] });
  }
  return groups.map((g) => g.members);
}

/** Arguments that were identical in every run of the cluster for a tool: the stable part of the routine. */
function commonArgs(members: readonly Loaded[], tool: string): [string, string][] {
  const per = members.map(
    (m) => m.trace.steps.find((s) => s.type === "tool" && s.tool === tool)?.args,
  );
  const first = per[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) return [];
  const out: [string, string][] = [];
  for (const [k, v] of Object.entries(first as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9_.-]{1,30}$/.test(k)) continue;
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") continue;
    if (String(v).length > 80) continue;
    const same = per.every(
      (a) =>
        a && typeof a === "object" && !Array.isArray(a) && (a as Record<string, unknown>)[k] === v,
    );
    if (same) out.push([k, String(v)]);
  }
  return out;
}

export class Distiller {
  private readonly min: number;
  private readonly threshold: number;
  private readonly minSteps: number;

  constructor(private readonly d: DistillerDeps) {
    this.min = d.minCluster ?? 3;
    this.threshold = d.similarity ?? 0.7;
    this.minSteps = d.minSteps ?? 2;
  }

  /** Read the recorded runs and create any candidates that are due. Safe to call repeatedly. */
  distill(opts: { taskType?: string } = {}): DistillResult {
    const result: DistillResult = { created: [], excluded: [], skipped: {} };
    const skip = (why: string): void => {
      result.skipped[why] = (result.skipped[why] ?? 0) + 1;
    };
    const existing = this.d.store.candidates.list();
    const heldOut = new Set(
      this.d.store.cases.list().flatMap((c) => (c.fromTraceId ? [c.fromTraceId] : [])),
    );
    const usedBy = (kind: "skill" | "sop"): Set<string> =>
      new Set(existing.filter((c) => c.kind === kind).flatMap((c) => c.sourceTraceIds));
    const usedSkill = usedBy("skill");
    const usedSop = usedBy("sop");

    const eligible: Loaded[] = [];
    for (const rec of this.d.store.traces.list(opts.taskType ? { taskType: opts.taskType } : {})) {
      if (rec.outcome !== "success" || !rec.trainingAllowed || rec.tainted || rec.contentWithheld)
        continue;
      if (heldOut.has(rec.id)) {
        result.excluded.push({ traceId: rec.id, reason: "held-out case" });
        continue;
      }
      let trace: Trace | undefined;
      try {
        trace = this.d.archive.get(rec.id);
      } catch {
        result.excluded.push({ traceId: rec.id, reason: "unreadable" });
        continue;
      }
      if (!trace) continue;
      // Read-time check, whatever the recorder did: a body the scrubber would still change is not material.
      if (failsScrubber(JSON.stringify(trace), this.d.scrub)) {
        result.excluded.push({ traceId: rec.id, reason: "failed the scrubber" });
        continue;
      }
      if (trace.taint.tainted || !trace.trainingAllowed) continue;
      const signature = stepSignature(trace);
      if (signature.length < this.minSteps) continue;
      eligible.push({ rec, trace, signature });
    }
    eligible.sort((a, b) =>
      a.rec.startedAt === b.rec.startedAt
        ? a.rec.id < b.rec.id
          ? -1
          : 1
        : a.rec.startedAt < b.rec.startedAt
          ? -1
          : 1,
    );

    const byTask = new Map<string, Loaded[]>();
    for (const l of eligible)
      byTask.set(l.rec.taskType, [...(byTask.get(l.rec.taskType) ?? []), l]);

    for (const [taskType, runs] of byTask) {
      // Skills: clusters of single runs.
      const fresh = runs.filter((r) => !usedSkill.has(r.rec.id));
      for (const members of cluster(fresh, (l) => l.signature, this.threshold)) {
        if (members.length < this.min) continue;
        const made = this.makeSkill(taskType, members, skip);
        if (made) result.created.push(made);
      }
      // SOPs: clusters of multi-person flows (runs of one ticket, by at least two employees).
      const flows = this.flowsOf(runs.filter((r) => !usedSop.has(r.rec.id)));
      for (const members of cluster(
        flows,
        (f) => f.map((l) => l.signature.join(">")),
        this.threshold,
      )) {
        if (members.length < this.min) continue;
        const made = this.makeSop(taskType, members, skip);
        if (made) result.created.push(made);
      }
    }
    for (const c of result.created) {
      this.d.audit
        ?.append({
          actor: "learning",
          action: "learning.candidate.created",
          subject: c.id,
          data: { kind: c.kind, taskType: c.taskType, sources: c.sourceTraceIds.length },
        })
        .catch(() => undefined);
    }
    return result;
  }

  private flowsOf(runs: Loaded[]): Loaded[][] {
    const byTicket = new Map<string, Loaded[]>();
    for (const r of runs) {
      if (!r.trace.ticketId) continue;
      byTicket.set(r.trace.ticketId, [...(byTicket.get(r.trace.ticketId) ?? []), r]);
    }
    return [...byTicket.values()].filter(
      (f) => f.length >= 2 && new Set(f.map((l) => l.trace.employeeId)).size >= 2,
    );
  }

  private makeSkill(
    taskType: string,
    members: Loaded[],
    skip: (why: string) => void,
  ): CandidateRecord | undefined {
    const seed = members[0] as Loaded;
    const clusterKey = sha256Hex(
      canonicalJson({ kind: "skill", taskType, signature: seed.signature }),
    );
    if (this.d.store.candidates.list({ clusterKey }).length > 0) return undefined;

    let omitted = 0;
    const lines = seed.signature.map((tool, i) => {
      const parts: string[] = [];
      for (const [k, v] of commonArgs(members, tool)) {
        const frag = `${k}=${JSON.stringify(v)}`;
        if (screenText(frag, { scrub: this.d.scrub, maxChars: 120 }).ok) parts.push(frag);
        else omitted++;
      }
      return `${i + 1}. \`${tool}\`${parts.length ? ` with ${parts.join(", ")}` : ""}`;
    });
    const employees = uniq(members.map((m) => m.trace.employeeId));
    const body = [
      `# ${taskType}`,
      "",
      `Distilled from ${members.length} successful runs by ${employees.length} employee${employees.length === 1 ? "" : "s"}. This is guidance only: it requests no tools, no hosts and no action classes, so it adds nothing to what a run may do.`,
      "",
      "## Routine seen in every run",
      "",
      ...lines,
      "",
      "## Habits",
      "",
      "- Read the result of each step before starting the next one.",
      "- Stop and report when a step fails; do not repeat the same failing call.",
      "",
    ].join("\n");
    const name = `${slug(taskType).slice(0, 50)}-${clusterKey.slice(0, 8)}`;
    const manifest = SkillManifest.parse({
      name,
      description: clip(
        `Routine distilled from ${members.length} successful runs of ${taskType}: ${seed.signature.join(" > ")}`,
        300,
      ),
      version: "0.1.0",
      license: "MIT",
      requires: { tools: [], hosts: [], classes: [] },
      taskTypes: [taskType],
    });
    const skillMd = serializeSkillMd(manifest, body);
    // Nothing that reaches a candidate may be something the scrubber would still change.
    if (
      failsScrubber(skillMd, this.d.scrub) ||
      !screenText(body, { scrub: this.d.scrub, maxChars: 8000, multiline: true }).ok
    ) {
      skip("screen");
      return undefined;
    }
    const files: SkillFile[] = [{ path: "SKILL.md", bytes: new TextEncoder().encode(skillMd) }];
    const loaded = loadSkillFromFiles(files);
    const findings = scanSkill({
      manifest,
      files,
      frontMatterLines: frontMatterLineCount(loaded.bodyStartLine),
    });
    if (findings.some((f) => f.severity === "high" || f.severity === "critical")) {
      skip("scan");
      return undefined;
    }
    const verdict = new ScanPolicy().decide(findings, "quarantine");
    const now = this.d.clock.now().toISOString();
    return this.d.store.candidates.put(
      CandidateRecord.parse({
        id: this.d.ids.next("cand"),
        kind: "skill",
        taskType,
        name,
        level: "quarantine",
        status: "quarantine",
        clusterKey,
        signature: seed.signature,
        sourceTraceIds: members.map((m) => m.rec.id),
        employeeIds: employees,
        manifest,
        skillMd,
        contentHash: computeContentHash(files),
        grantLayer: [],
        scan: { decision: verdict.decision, rules: uniq(findings.map((f) => f.rule)).sort() },
        omittedFragments: omitted,
        createdAt: now,
        updatedAt: now,
      }),
    );
  }

  private makeSop(
    taskType: string,
    flows: Loaded[][],
    skip: (why: string) => void,
  ): CandidateRecord | undefined {
    const seed = flows[0] as Loaded[];
    const segments = seed.map((l) => l.signature);
    const clusterKey = sha256Hex(canonicalJson({ kind: "sop", taskType, segments }));
    if (this.d.store.candidates.list({ clusterKey }).length > 0) return undefined;
    const department = DepartmentId.safeParse(taskType.split(".")[0]);
    if (!department.success) {
      skip("department");
      return undefined;
    }
    const people = uniq(flows.flatMap((f) => f.map((l) => l.trace.employeeId)));
    // Segments map onto the fixed loop in order; a flow can only add instructions, never remove a gate.
    const stageFor = (i: number): "build" | "verify" | "review" =>
      i === 0 ? "build" : i === 1 ? "verify" : "review";
    const stages: Record<string, { instructions: string; requires: never[]; roles: never[] }> = {};
    segments.forEach((sig, i) => {
      const st = stageFor(i);
      const text = `Observed in ${flows.length} flows: ${sig.join(", then ")}. The next step was done by a different person, so leave a clear handoff note.`;
      stages[st] = {
        instructions: [stages[st]?.instructions, text].filter(Boolean).join(" "),
        requires: [],
        roles: [],
      };
    });
    const id = `sop-${slug(taskType).slice(0, 40)}-${clusterKey.slice(0, 8)}`;
    const sop = {
      id,
      title: clip(`Flow distilled for ${taskType}`, 120),
      version: "0.1.0",
      department: department.data,
      taskTypes: [taskType],
      stages,
      maxFixRounds: 3,
    };
    const text = Object.values(stages)
      .map((s) => s.instructions)
      .join("\n");
    if (
      failsScrubber(text, this.d.scrub) ||
      !screenText(text, { scrub: this.d.scrub, maxChars: 4000, multiline: true }).ok
    ) {
      skip("screen");
      return undefined;
    }
    const now = this.d.clock.now().toISOString();
    return this.d.store.candidates.put(
      CandidateRecord.parse({
        id: this.d.ids.next("cand"),
        kind: "sop",
        taskType,
        name: id,
        level: "quarantine",
        status: "quarantine",
        clusterKey,
        signature: segments.map((s) => s.join(">")),
        sourceTraceIds: flows.flatMap((f) => f.map((l) => l.rec.id)),
        employeeIds: people,
        sop,
        grantLayer: [],
        scan: { decision: "allow", rules: [] },
        omittedFragments: 0,
        createdAt: now,
        updatedAt: now,
      }),
    );
  }
}

/** The files of a skill candidate, ready for `SkillRegistry.install(dir, "quarantine")` after writing them to a directory. */
export function candidateFiles(c: CandidateRecord): SkillFile[] {
  if (c.kind !== "skill" || !c.skillMd) return [];
  return [{ path: "SKILL.md", bytes: new TextEncoder().encode(c.skillMd) }];
}
