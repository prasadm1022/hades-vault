/**
 * vaultd's own table of tools and what they do to the world. Classification lives here, inside
 * the trust boundary, so the runtime (or a hijacked model) can never declare a dangerous call
 * harmless: the `actionClass` on a runtime ToolSpec is advisory, this table is authoritative.
 *
 * Unknown tools classify as `irreversible`, the most restrictive class, so they always need a
 * human-approved card; their output is treated as untrusted.
 */
import { ActionClass, canonicalJson, type ToolCall } from "@hades/schemas";
import { isValidToolName } from "./grants";
import { parseRemoteUrl } from "./remote-url";

export interface CallDescription {
  title: string;
  summary: string;
  facts: Record<string, string>;
}

/**
 * Where a call goes, so the gateway can hold it to a grant's `hosts` and `roots`. One grant must
 * allow all of it (see `GrantTarget`).
 */
export interface CallTarget {
  /** Paths the call reads or writes; relative ones are read from the grant's first root. */
  paths?: string[];
  hosts?: string[];
  /** The grant must name hosts: for this call, "no host limit" is not enough. */
  requireHosts?: boolean;
  /** The call cannot be placed, so it is refused. The text is shown to the caller. */
  invalid?: string;
}

export interface ToolDescriptor {
  name: string;
  /** Class when no classifier is given, and the fallback when the classifier fails. */
  actionClass: ActionClass;
  /** Per-call classification from structured arguments (for example `git push`). */
  classify?: (args: Record<string, unknown>) => ActionClass;
  /** Where the call goes, from its structured arguments (for example the URL of a push). */
  target?: (args: Record<string, unknown>) => CallTarget | undefined;
  /** Human restatement of a call from its structured fields. Defaults to a generic one. */
  describe?: (args: Record<string, unknown>) => { title: string; summary: string };
  /** The tool's output comes from outside the trust boundary and taints the run. */
  untrustedOutput?: boolean;
  /** Taint source label for untrusted output; defaults to `tool:<name>`. */
  taintSource?: (args: Record<string, unknown>) => string;
}

const MAX_FACT = 300;
const MAX_FACTS = 24;

/** Render a value for a human: canonical JSON, control characters removed, length capped. */
export function renderFact(v: unknown): string {
  let s: string;
  try {
    s = typeof v === "string" ? v : canonicalJson(v);
  } catch {
    s = "[unrenderable]";
  }
  // Strip control and bidi-override characters so a value cannot spoof the card layout.
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  s = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ");
  return s.length > MAX_FACT ? `${s.slice(0, MAX_FACT)}... (${s.length} chars)` : s;
}

const ORDER: ActionClass[] = ActionClass.options;
/** The more dangerous of two classes, by the order of the ActionClass enum. */
export const maxClass = (a: ActionClass, b: ActionClass): ActionClass =>
  ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b;

export class ToolCatalog {
  private readonly tools = new Map<string, ToolDescriptor>();

  constructor(descriptors: ToolDescriptor[] = []) {
    for (const d of descriptors) this.register(d);
  }

  register(d: ToolDescriptor): this {
    if (!isValidToolName(d.name)) throw new TypeError("catalog: invalid tool name");
    ActionClass.parse(d.actionClass);
    if (this.tools.has(d.name)) throw new TypeError(`catalog: duplicate tool ${d.name}`);
    this.tools.set(d.name, d);
    return this;
  }

  has(tool: string): boolean {
    return this.tools.has(tool);
  }

  names(): string[] {
    return [...this.tools.keys()].sort();
  }

  /** Authoritative class for this exact call. Unknown tools and classifier failures fail closed. */
  classify(call: Pick<ToolCall, "tool" | "args">): ActionClass {
    const d = this.tools.get(call.tool);
    if (!d) return "irreversible";
    if (!d.classify) return d.actionClass;
    try {
      const r = ActionClass.safeParse(d.classify(call.args));
      return r.success ? r.data : "irreversible";
    } catch {
      return "irreversible";
    }
  }

  /** Where this call goes, or undefined when the tool has no target. A failing function refuses. */
  targetOf(call: Pick<ToolCall, "tool" | "args">): CallTarget | undefined {
    const d = this.tools.get(call.tool);
    if (!d?.target) return undefined;
    try {
      return d.target(call.args);
    } catch {
      return { invalid: "the call's destination could not be determined" };
    }
  }

  isUntrustedOutput(tool: string): boolean {
    const d = this.tools.get(tool);
    return d ? d.untrustedOutput === true : true;
  }

  taintSource(call: Pick<ToolCall, "tool" | "args">): string {
    const d = this.tools.get(call.tool);
    try {
      if (d?.taintSource) return renderFact(d.taintSource(call.args)).slice(0, 200);
    } catch {
      // fall through to the generic label
    }
    return `tool:${call.tool}`;
  }

  /**
   * Restate a call for a human from vault-side data: the catalog's own wording plus the exact
   * structured arguments that will execute. Never uses text the model wrote about the call.
   */
  describe(call: Pick<ToolCall, "tool" | "args">): CallDescription & { actionClass: ActionClass } {
    const actionClass = this.classify(call);
    const d = this.tools.get(call.tool);
    let title = `${call.tool} (${actionClass})`;
    let summary = d
      ? `Run ${call.tool} as a ${actionClass} action with the arguments below.`
      : `Run ${call.tool}, a tool vaultd does not know, treated as irreversible.`;
    if (d?.describe) {
      try {
        const r = d.describe(call.args);
        title = renderFact(r.title);
        summary = renderFact(r.summary);
      } catch {
        // keep the generic restatement
      }
    }
    const facts: Record<string, string> = { tool: call.tool, class: actionClass };
    const keys = Object.keys(call.args).sort();
    for (const k of keys.slice(0, MAX_FACTS))
      facts[`arg.${renderFact(k).slice(0, 64)}`] = renderFact(call.args[k]);
    if (keys.length > MAX_FACTS) facts["arg.more"] = `${keys.length - MAX_FACTS} more arguments`;
    return { title, summary, facts, actionClass };
  }
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

const GIT_READ = new Set([
  "status",
  "log",
  "diff",
  "show",
  "blame",
  "rev-parse",
  "ls-files",
  "branch-list",
]);
const GIT_LOCAL = new Set([
  "add",
  "commit",
  "branch",
  "checkout",
  "switch",
  "restore",
  "stash",
  "merge",
  "rebase",
  "tag",
  "init",
  "reset",
  "mv",
  "rm",
  "fetch",
  "clone",
]);
const GIT_EXTERNAL = new Set(["push"]);

/** Classify `git` by subcommand. Anything not listed is irreversible. */
export function classifyGit(args: Record<string, unknown>): ActionClass {
  const sub = str(args.subcommand);
  if (GIT_READ.has(sub)) return "read";
  if (GIT_EXTERNAL.has(sub)) return "write-external";
  if (GIT_LOCAL.has(sub)) return "write-local";
  return "irreversible";
}

/**
 * `git push` goes where its `remoteUrl` says. The runtime's git tool resolves that URL itself
 * (`git remote get-url --push`) and puts it in the call, so the receipt's argument hash binds it;
 * without one, or with one that is not a plain network or local URL, the push is refused. A push
 * over the network needs a grant that names hosts: "no host limit" does not cover it.
 */
export function pushTarget(args: Record<string, unknown>): CallTarget | undefined {
  if (str(args.subcommand) !== "push") return undefined;
  const url = str(args.remoteUrl);
  if (url === "")
    return {
      invalid:
        "a push needs the push URL the git tool resolves (remoteUrl): name a remote and give an absolute cwd",
    };
  const t = parseRemoteUrl(url);
  if (!t)
    return {
      invalid:
        "that push URL is not allowed (credentials in it, ext::, an unknown scheme, or a relative path)",
    };
  return t.kind === "network" ? { hosts: [t.host], requireHosts: true } : { paths: [t.path] };
}

/** The directory a `git` call runs in (when it names one) and, for a push, where it pushes to. */
export function gitTarget(args: Record<string, unknown>): CallTarget | undefined {
  const push = pushTarget(args);
  if (push?.invalid) return push;
  const cwd = typeof args.cwd === "string" && args.cwd !== "" ? [args.cwd] : [];
  const paths = [...cwd, ...(push?.paths ?? [])];
  if (paths.length === 0 && !push) return undefined;
  return {
    ...(paths.length ? { paths } : {}),
    ...(push?.hosts ? { hosts: push.hosts, requireHosts: true } : {}),
  };
}

/** The file tools name one path (relative ones are read from the first root, as the tools do). */
export function pathArgTarget(args: Record<string, unknown>): CallTarget | undefined {
  return typeof args.path === "string" && args.path !== "" ? { paths: [args.path] } : undefined;
}

/** `net.fetch` goes to the host of its URL. An unreadable URL is left to the broker to refuse. */
export function fetchTarget(args: Record<string, unknown>): CallTarget | undefined {
  try {
    return { hosts: [new URL(str(args.url)).hostname] };
  } catch {
    return undefined;
  }
}

/** `net.fetch`: safe methods read, anything else writes to the outside world. */
export function classifyFetch(args: Record<string, unknown>): ActionClass {
  const m = str(args.method).toUpperCase() || "GET";
  if (m === "GET" || m === "HEAD") return "read";
  if (["POST", "PUT", "PATCH", "DELETE"].includes(m)) return "write-external";
  return "irreversible";
}

const fetchHost = (args: Record<string, unknown>): string => {
  try {
    return new URL(str(args.url)).hostname;
  } catch {
    return "unknown";
  }
};

const count = (v: unknown): number => (Array.isArray(v) ? v.length : 0);

/**
 * Operations of a connector, by class. Tool names are `<connector id>.<operation>`, the same as
 * `connectorCatalogEntries` in @hades/connectors. Connector output is written by strangers (mail
 * bodies, calendar invitations, API answers), so it is always untrusted and taints the run.
 */
function connectorTools(
  id: string,
  ops: Record<string, ActionClass>,
  more: Record<string, Partial<ToolDescriptor>> = {},
): ToolDescriptor[] {
  return Object.entries(ops).map(([op, actionClass]) => ({
    name: `${id}.${op}`,
    actionClass,
    untrustedOutput: true,
    ...(more[op] ?? {}),
  }));
}

/**
 * A starting catalog for the built-in tools. The runtime's tool names are wired here; packs and
 * connectors register more with `catalog.register(...)` inside vaultd, never from the runtime.
 */
export function defaultCatalog(): ToolCatalog {
  return new ToolCatalog([
    { name: "fs.read", actionClass: "read", target: pathArgTarget },
    { name: "fs.list", actionClass: "read", target: pathArgTarget },
    { name: "fs.search", actionClass: "read", target: pathArgTarget },
    { name: "fs.write", actionClass: "write-local", target: pathArgTarget },
    { name: "fs.edit", actionClass: "write-local", target: pathArgTarget },
    { name: "fs.delete", actionClass: "write-local", target: pathArgTarget },
    { name: "memory.read", actionClass: "read" },
    { name: "memory.write", actionClass: "write-local" },
    { name: "exec.run", actionClass: "write-local" },
    {
      name: "git",
      actionClass: "irreversible",
      classify: classifyGit,
      target: gitTarget,
      describe: (a) => ({
        title: `git ${renderFact(str(a.subcommand))}`,
        summary: `Run git ${renderFact(str(a.subcommand))} in the workspace.`,
      }),
    },
    { name: "gh", actionClass: "write-external", untrustedOutput: true },
    // HV-067. Opening a DRAFT pull request is an external write: a policy receipt bound to the
    // exact arguments, no card. The tool writes `draft: true` itself and offers no way to merge,
    // mark ready or deploy; those are reserved (below), so a human-approved card is needed for each.
    {
      name: "git.draft_pr",
      actionClass: "write-external",
      untrustedOutput: true,
      describe: (a) => ({
        title: `Open a draft pull request in ${renderFact(str(a.repo))}`,
        summary: `Open a DRAFT pull request from ${renderFact(str(a.head))} into ${renderFact(str(a.base))}. It is not merged and not marked ready for review.`,
      }),
    },
    // Not offered as tools by the runtime. Listed so that if one is ever called it has the class
    // and the wording the draft-PR tool documents (every one needs a human-approved card).
    { name: "git.merge_pr", actionClass: "irreversible", untrustedOutput: true },
    { name: "git.mark_ready", actionClass: "publish", untrustedOutput: true },
    { name: "deploy.production", actionClass: "cloud-resource", untrustedOutput: true },
    // The connectors that ship with @hades/connectors. Others (the reference HTTP connector, a
    // company's own) are registered by whoever wires them, with `connectorCatalogEntries`; until
    // then their tools are unknown and so irreversible: a card for every call.
    ...connectorTools("mail-read", {
      "folders.list": "read",
      "messages.list": "read",
      "messages.get": "read",
    }),
    ...connectorTools(
      "mail-send",
      { "messages.send": "publish" },
      {
        // A sent message cannot be recalled and is read by someone else: it is publishing.
        "messages.send": {
          describe: (a) => ({
            title: `Send email: ${renderFact(str(a.subject))}`,
            summary: `Send a plain-text email to ${count(a.to) + count(a.cc) + count(a.bcc)} recipient(s). A sent message cannot be recalled.`,
          }),
        },
      },
    ),
    ...connectorTools("calendar", {
      "calendars.list": "read",
      "events.list": "read",
      "events.create": "publish",
    }),
    {
      name: "net.fetch",
      actionClass: "irreversible",
      classify: classifyFetch,
      target: fetchTarget,
      untrustedOutput: true,
      taintSource: (a) => `web:${fetchHost(a)}`,
      describe: (a) => ({
        title: `${renderFact(str(a.method) || "GET")} ${fetchHost(a)}`,
        summary: `HTTP ${renderFact(str(a.method) || "GET")} to ${renderFact(str(a.url))} through the egress broker.`,
      }),
    },
  ]);
}
