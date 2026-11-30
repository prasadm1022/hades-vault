import { RoleTemplate, type ActionClass, type DepartmentId, type Grant } from "@hades/schemas";
import { fail } from "./errors";

/**
 * Role templates by id. Packs register rich templates later; the built-in set is small and exists
 * so the loop runs end to end. A template's grants are only a wish list: HR intersects them with
 * the hiring department's ceiling.
 */
export interface RoleEntry {
  template: RoleTemplate;
  /** Generic roles (project manager, reviewer, tester) can be hired into any department. */
  generic: boolean;
}

const g = (tool: string, ...classes: ActionClass[]): Grant => ({ tool, classes, constraints: {} });
const RW: ActionClass[] = ["read", "write-local"];

const builtin = (
  id: string,
  title: string,
  department: DepartmentId,
  team: string,
  description: string,
  defaultGrants: Grant[],
): RoleTemplate =>
  RoleTemplate.parse({
    id,
    title,
    department,
    team,
    description,
    defaultGrants,
    defaultSkills: [],
  });

export const BUILTIN_ROLES: readonly RoleEntry[] = [
  {
    generic: false,
    template: builtin(
      "chief-of-staff",
      "Chief of Staff",
      "executive",
      "office",
      "Turns the CEO's goals into charters and keeps departments aligned. Never approves on the CEO's behalf.",
      [g("docs.*", ...RW), g("org.*", ...RW), g("fs.read", "read")],
    ),
  },
  {
    generic: false,
    template: builtin(
      "intake-analyst",
      "Intake Analyst",
      "executive",
      "office",
      "Reads incoming goals, separates the ask from noise and drafts objectives and success criteria.",
      [g("docs.*", ...RW), g("org.*", "read")],
    ),
  },
  {
    generic: true,
    template: builtin(
      "project-manager",
      "Project Manager",
      "executive",
      "office",
      "Leads a team through brief, plan, build, verify, review, deliver and retro; writes the brief and the delivery note.",
      [g("docs.*", ...RW), g("org.*", ...RW), g("fs.read", "read")],
    ),
  },
  {
    generic: false,
    template: builtin(
      "architect",
      "Architect",
      "software-development",
      "delivery",
      "Plans the change: files touched, approach, risks and the tests that prove it.",
      [g("fs.*", "read"), g("git.*", "read"), g("docs.*", ...RW)],
    ),
  },
  {
    generic: false,
    template: builtin(
      "implementer",
      "Implementer",
      "software-development",
      "delivery",
      "Makes the change on a branch and opens a draft PR. Never merges or deploys.",
      [
        g("fs.*", ...RW),
        g("git.*", ...RW),
        g("exec.*", ...RW),
        g("github.pr.draft", "read", "write-external"),
      ],
    ),
  },
  {
    generic: true,
    template: builtin(
      "reviewer",
      "Reviewer",
      "software-development",
      "delivery",
      "Reviews someone else's work against the acceptance criteria and writes a pass or fail report.",
      [g("fs.*", "read"), g("git.*", "read"), g("docs.*", ...RW)],
    ),
  },
  {
    generic: true,
    template: builtin(
      "tester",
      "Tester",
      "software-development",
      "delivery",
      "Runs the tests and checks that prove the acceptance criteria and records the test run.",
      [g("fs.*", "read"), g("exec.*", ...RW), g("exec.test", ...RW)],
    ),
  },
  {
    generic: false,
    template: builtin(
      "researcher",
      "Researcher",
      "research-development",
      "research",
      "Investigates a question through vault-fetched sources and writes a cited report.",
      [g("net.fetch", "read"), g("fs.*", ...RW), g("docs.*", ...RW)],
    ),
  },
  {
    generic: false,
    template: builtin(
      "citation-checker",
      "Citation Checker",
      "research-development",
      "research",
      "Checks that every claim in a report is backed by a cited source that says what it claims.",
      [g("net.fetch", "read"), g("docs.*", "read"), g("fs.read", "read")],
    ),
  },
  {
    generic: false,
    template: builtin(
      "hr-talent",
      "Talent Partner",
      "hr",
      "talent",
      "Staffs teams from role templates within department ceilings.",
      [g("org.*", ...RW)],
    ),
  },
  {
    generic: false,
    template: builtin(
      "learning-reviewer",
      "Learning Reviewer",
      "hr",
      "talent",
      "Reads retros and proposes lessons for the learning plane; never widens anyone's hands.",
      [g("org.*", "read"), g("docs.*", ...RW)],
    ),
  },
];

export class RoleRegistry {
  private readonly roles = new Map<string, RoleEntry>();

  constructor(entries: readonly RoleEntry[] = BUILTIN_ROLES) {
    for (const e of entries) this.register(e.template, { generic: e.generic });
  }

  /** Validates the template (it may come from a pack file) and replaces any earlier one. */
  register(template: unknown, opts: { generic?: boolean } = {}): RoleTemplate {
    const t = RoleTemplate.parse(template);
    this.roles.set(t.id, {
      template: t,
      generic: opts.generic ?? this.roles.get(t.id)?.generic ?? false,
    });
    return t;
  }

  get(id: string): RoleTemplate | undefined {
    return this.roles.get(id)?.template;
  }

  require(id: string): RoleTemplate {
    return (
      this.get(id) ?? fail("unknown-role", `no role template "${id}"; register one from a pack`)
    );
  }

  /** May this role be hired into `dept`? Its own department, or any department if generic. */
  hireableInto(id: string, dept: DepartmentId): boolean {
    const e = this.roles.get(id);
    return !!e && (e.generic || e.template.department === dept);
  }

  list(): RoleTemplate[] {
    return [...this.roles.values()].map((e) => e.template).sort((a, b) => a.id.localeCompare(b.id));
  }
}
