import {
  DepartmentSpec,
  RESERVED_CLASSES,
  type ActionClass,
  type DepartmentId,
  type Grant,
} from "@hades/schemas";

/**
 * The 13 departments as data. Ceilings are the most a department's hands can ever hold; reserved
 * classes in a ceiling are listed in `approvalRequired`, meaning each use still needs a
 * human-approved card and a receipt (security invariant 4) — the ceiling only makes it possible.
 */
export interface DepartmentDefinition extends DepartmentSpec {
  /** Reserved classes present in the ceiling. Each use needs an approved card. */
  approvalRequired: ActionClass[];
  /** Extra condition on top of the arrival week, e.g. "after a product exists". */
  arrivalCondition?: string;
  /** Task vocabulary for `<department>.<task>` task types; the first match by keyword wins. */
  tasks: { id: string; keywords: string[] }[];
}

const g = (tool: string, ...classes: ActionClass[]): Grant => ({ tool, classes, constraints: {} });

const RW: ActionClass[] = ["read", "write-local"];

const defs: DepartmentDefinition[] = [
  {
    id: "executive",
    title: "Executive Office",
    wave: 1,
    arrivesWeek: 14,
    teams: [
      {
        name: "office",
        roles: ["project-manager", "chief-of-staff", "intake-analyst", "reviewer"],
      },
    ],
    guardrails: [
      "Proposes charters and routing; only you confirm a charter.",
      "Cannot approve its own spending, new departments or sign-offs.",
    ],
    hasVeto: false,
    ceiling: [g("fs.read", "read"), g("docs.*", ...RW), g("org.*", ...RW)],
    approvalRequired: [],
    tasks: [
      { id: "intake", keywords: ["goal", "intake", "charter"] },
      { id: "planning", keywords: ["plan", "roadmap", "strategy", "prioriti"] },
      { id: "decision", keywords: ["decide", "decision", "choose"] },
    ],
  },
  {
    id: "software-development",
    title: "Software Development",
    wave: 1,
    arrivesWeek: 14,
    teams: [
      {
        name: "delivery",
        roles: ["project-manager", "architect", "implementer", "reviewer", "tester"],
      },
    ],
    guardrails: [
      "Draft PRs only; production deploys need your approval.",
      "Never merges to the default branch on its own.",
    ],
    hasVeto: false,
    ceiling: [
      g("fs.*", ...RW),
      // The runtime has one tool called `git` (vaultd classifies it by subcommand), not a `git.*` family.
      // write-external is left out on purpose: no role pushes (F7: the old `git.*` matched nothing).
      g("git", ...RW),
      g("exec.*", ...RW),
      g("git.draft_pr", "read", "write-external"),
      g("deploy.*", "read", "cloud-resource"),
    ],
    approvalRequired: ["cloud-resource"],
    tasks: [
      { id: "lint-fix", keywords: ["lint", "format", "eslint", "prettier"] },
      { id: "bug-fix", keywords: ["bug", "fix", "crash", "error", "broken", "regression"] },
      { id: "tests", keywords: ["test", "coverage"] },
      { id: "refactor", keywords: ["refactor", "clean up", "cleanup", "simplify"] },
      { id: "docs", keywords: ["readme", "docs", "documentation"] },
      { id: "dependency-update", keywords: ["dependency", "upgrade", "bump"] },
      {
        id: "feature",
        keywords: ["add", "feature", "implement", "build", "support", "cli", "api"],
      },
    ],
  },
  {
    id: "research-development",
    title: "Research & Development",
    wave: 1,
    arrivesWeek: 14,
    teams: [
      {
        name: "research",
        roles: ["project-manager", "researcher", "citation-checker", "reviewer"],
      },
    ],
    guardrails: [
      "Research only: reads the web through the vault and cites every claim.",
      "Fetched content taints the run; nothing it reads can grant new permissions.",
    ],
    hasVeto: false,
    ceiling: [g("net.fetch", "read"), g("fs.*", ...RW), g("docs.*", ...RW)],
    approvalRequired: [],
    tasks: [
      { id: "literature-review", keywords: ["paper", "literature", "survey", "study"] },
      { id: "comparison", keywords: ["compare", "comparison", "versus", " vs ", "alternatives"] },
      { id: "prototype", keywords: ["prototype", "experiment", "spike"] },
      { id: "research", keywords: ["research", "investigate", "find out", "explore"] },
    ],
  },
  {
    id: "hr",
    title: "HR",
    wave: 1,
    arrivesWeek: 14,
    teams: [
      { name: "talent", roles: ["project-manager", "hr-talent", "learning-reviewer", "reviewer"] },
    ],
    guardrails: [
      "Hires from role templates within the department ceiling; cannot widen anyone's hands.",
      "Retires an employee after 2 failed reviews or any guardrail breach.",
    ],
    hasVeto: false,
    ceiling: [g("org.*", ...RW), g("fs.read", "read")],
    approvalRequired: [],
    tasks: [
      { id: "staffing", keywords: ["hire", "staff", "team", "role"] },
      { id: "review", keywords: ["performance", "review", "retire"] },
    ],
  },
  {
    id: "ops",
    title: "Operations",
    wave: 2,
    arrivesWeek: 28,
    teams: [{ name: "operations", roles: ["project-manager", "ops-engineer", "reviewer"] }],
    guardrails: [
      "Runs maintenance and monitoring; infrastructure changes need your approval.",
      "Backups and restores are tested before they are trusted.",
    ],
    hasVeto: false,
    ceiling: [g("fs.*", ...RW), g("exec.*", ...RW), g("infra.*", "read", "cloud-resource")],
    approvalRequired: ["cloud-resource"],
    tasks: [
      { id: "maintenance", keywords: ["maintenance", "backup", "restore", "rotate"] },
      { id: "monitoring", keywords: ["monitor", "alert", "uptime", "incident"] },
    ],
  },
  {
    id: "security",
    title: "Security",
    wave: 2,
    arrivesWeek: 28,
    teams: [{ name: "security", roles: ["project-manager", "security-engineer", "reviewer"] }],
    guardrails: [
      "Can veto releases; only you can override.",
      "Never holds or reads secret values; scans run read-only.",
    ],
    hasVeto: true,
    ceiling: [g("fs.read", "read"), g("scan.*", ...RW), g("exec.*", ...RW)],
    approvalRequired: [],
    tasks: [
      { id: "security-review", keywords: ["security", "threat", "audit", "review"] },
      { id: "vulnerability-scan", keywords: ["vulnerab", "cve", "scan", "dependency"] },
    ],
  },
  {
    id: "finance",
    title: "Finance",
    wave: 2,
    arrivesWeek: 28,
    teams: [{ name: "finance", roles: ["project-manager", "accountant", "reviewer"] }],
    guardrails: [
      "Drafts payments; you execute at the bank.",
      "Keeps a double-entry ledger; no money moves from inside hades.",
    ],
    hasVeto: false,
    ceiling: [g("ledger.*", ...RW), g("payments.draft", ...RW), g("fs.*", ...RW)],
    approvalRequired: [],
    tasks: [
      { id: "bookkeeping", keywords: ["ledger", "bookkeeping", "reconcile", "invoice"] },
      { id: "reporting", keywords: ["report", "close", "p&l", "cash flow"] },
      { id: "payments", keywords: ["payment", "pay", "bill"] },
    ],
  },
  {
    id: "qa-audit",
    title: "QA & Audit",
    wave: 2,
    arrivesWeek: 28,
    teams: [{ name: "audit", roles: ["project-manager", "auditor", "tester"] }],
    guardrails: [
      "Can veto releases that fail its checks; only you can override.",
      "Independent of the teams it audits: read-only on their work.",
    ],
    hasVeto: true,
    ceiling: [g("fs.read", "read"), g("audit.*", ...RW), g("exec.test", ...RW)],
    approvalRequired: [],
    tasks: [
      { id: "quality-check", keywords: ["qa", "quality", "check", "verify"] },
      { id: "internal-audit", keywords: ["audit", "compliance", "control"] },
    ],
  },
  {
    id: "data",
    title: "Data & Analytics",
    wave: 2,
    arrivesWeek: 28,
    teams: [{ name: "analytics", roles: ["project-manager", "data-analyst", "reviewer"] }],
    guardrails: [
      "Works on copies and aggregates; no personal data leaves the vault.",
      "External data sources are read-only and taint the run.",
    ],
    hasVeto: false,
    ceiling: [g("fs.*", "read"), g("data.*", "read"), g("net.fetch", "read")],
    approvalRequired: [],
    tasks: [
      { id: "analysis", keywords: ["analy", "metric", "dashboard", "kpi"] },
      { id: "pipeline", keywords: ["pipeline", "etl", "ingest", "dataset"] },
    ],
  },
  {
    id: "legal-compliance",
    title: "Legal & Compliance",
    wave: 3,
    arrivesWeek: 38,
    teams: [{ name: "legal", roles: ["project-manager", "counsel-assistant", "reviewer"] }],
    guardrails: [
      "Must approve before any marketing send or live trade.",
      "Can veto; only you can override.",
      "Drafts documents; never signs on your behalf.",
    ],
    hasVeto: true,
    ceiling: [g("docs.*", ...RW), g("fs.read", "read")],
    approvalRequired: [],
    tasks: [
      { id: "contract-review", keywords: ["contract", "terms", "agreement", "license"] },
      { id: "compliance-check", keywords: ["compliance", "gdpr", "privacy", "consent", "policy"] },
    ],
  },
  {
    id: "marketing",
    title: "Marketing",
    wave: 3,
    arrivesWeek: 38,
    teams: [{ name: "growth", roles: ["project-manager", "marketer", "reviewer"] }],
    guardrails: [
      "Every send or publish needs legal sign-off and your approval.",
      "Opt-in contacts only; no scraping sites that forbid it.",
    ],
    hasVeto: false,
    ceiling: [
      g("docs.*", ...RW),
      g("fs.*", ...RW),
      g("email.draft", ...RW),
      g("publish.*", "read", "publish"),
    ],
    approvalRequired: ["publish"],
    tasks: [
      { id: "campaign", keywords: ["campaign", "newsletter", "email", "launch"] },
      { id: "content", keywords: ["blog", "post", "content", "copy", "social"] },
    ],
  },
  {
    id: "treasury-trading",
    title: "Treasury & Trading",
    wave: 3,
    arrivesWeek: 38,
    teams: [{ name: "trading", roles: ["project-manager", "trader", "risk-analyst"] }],
    guardrails: [
      "Paper only until 30 clean days and an external review.",
      "No withdraw-capable keys.",
      "Legal must approve before any live trade.",
    ],
    hasVeto: false,
    // Paper engine tools only: no trading, money or credential class can ever reach these hands.
    ceiling: [g("paper.*", ...RW), g("market.*", "read"), g("fs.*", ...RW)],
    approvalRequired: [],
    tasks: [
      { id: "paper-strategy", keywords: ["strategy", "backtest", "paper", "trade"] },
      { id: "treasury-report", keywords: ["treasury", "cash", "exposure", "risk"] },
    ],
  },
  {
    id: "sales-support",
    title: "Sales & Support",
    wave: 3,
    arrivesWeek: 38,
    arrivalCondition: "after a product exists",
    teams: [{ name: "support", roles: ["project-manager", "support-agent", "reviewer"] }],
    guardrails: [
      "Answers from approved knowledge; refunds and discounts need your approval.",
      "Drafts replies; sends only through the approval path.",
    ],
    hasVeto: false,
    ceiling: [g("docs.*", ...RW), g("crm.*", ...RW), g("email.draft", ...RW)],
    approvalRequired: [],
    tasks: [
      { id: "support-reply", keywords: ["support", "ticket", "customer", "reply"] },
      { id: "sales-outreach", keywords: ["sales", "lead", "prospect", "deal"] },
    ],
  },
];

// Validate the data against the shared schema at load: a bad edit fails at import, not at run time.
for (const d of defs) DepartmentSpec.parse(d);

export const DEPARTMENTS: Readonly<Record<DepartmentId, DepartmentDefinition>> = Object.freeze(
  Object.fromEntries(defs.map((d) => [d.id, d])) as Record<DepartmentId, DepartmentDefinition>,
);

export const DEPARTMENT_IDS = defs.map((d) => d.id);

export const department = (id: DepartmentId): DepartmentDefinition => DEPARTMENTS[id];

export const VETO_HOLDERS: readonly DepartmentId[] = defs.filter((d) => d.hasVeto).map((d) => d.id);

/** Reserved classes a department ceiling contains; each use needs a human-approved card. */
export const reservedInCeiling = (d: DepartmentSpec): ActionClass[] => [
  ...new Set(d.ceiling.flatMap((gr) => gr.classes).filter((c) => RESERVED_CLASSES.includes(c))),
];

/** Departments present by a given week of the plan (the product condition is the caller's call). */
export const departmentsByWeek = (week: number, productExists = false): DepartmentId[] =>
  defs
    .filter((d) => d.arrivesWeek <= week && (!d.arrivalCondition || productExists))
    .map((d) => d.id);

/** Task type for a piece of work in a department: `<department>.<task>`, falling back to general. */
export function taskTypeFor(dept: DepartmentId, text: string): string {
  const t = ` ${text.toLowerCase()} `;
  const hit = DEPARTMENTS[dept].tasks.find((task) => task.keywords.some((k) => t.includes(k)));
  return `${dept}.${hit ? hit.id : "general"}`;
}
