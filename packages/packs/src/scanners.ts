import { createHash } from "node:crypto";
import { canonicalJson, Sha256Hex, ToolSpec, type ActionClass } from "@hades/schemas";
import { z } from "zod";

/**
 * Adapters for the scanners the Security pack uses (trivy, semgrep, gitleaks, ZAP). Each scanner
 * runs as a separate, pinned process; copyleft and other-language tools stay out of this repository.
 * What lives here is the part that must be trusted code: reading a report into one small, safe shape.
 *
 * A scanner report is data from outside the core, so every parser validates it with zod, caps its
 * size and the number of findings, strips control and bidirectional characters, and keeps only the
 * fields it needs. Secret values, matched text, source lines, attack strings and response snippets
 * are never copied (invariant 8: no secret value in any log, error, trace or snapshot).
 *
 * Nothing here launches a scanner. The runtime does, and refuses to when `requirePin` fails.
 */
export type ScannerId = "trivy" | "semgrep" | "gitleaks" | "zap";
export const SCANNERS: readonly ScannerId[] = ["trivy", "semgrep", "gitleaks", "zap"];
export const SEVERITIES = ["info", "low", "medium", "high", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

export type ScannerErrorCode = "too-large" | "bad-json" | "bad-shape" | "unpinned";
export class ScannerError extends Error {
  constructor(
    readonly code: ScannerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ScannerError";
  }
}

export interface NormalizedFinding {
  scanner: ScannerId;
  /** Advisory, rule or alert id. */
  id: string;
  severity: Severity;
  title: string;
  /** `path:line`, a URI, or `package@version`. */
  where: string;
  fixedIn?: string;
  /** Stable hash of scanner, id and place, so the same finding is the same across runs. */
  fingerprint: string;
}

export interface ScanParse {
  scanner: ScannerId;
  findings: NormalizedFinding[];
  /** Things the reader should know: a partial scan, or a report that held secret values. */
  warnings: string[];
  /** More findings than the cap were in the report; the rest were dropped. */
  truncated: boolean;
}

export const MAX_REPORT_BYTES = 8 * 1024 * 1024;
export const MAX_FINDINGS = 5000;

// C0 and C1 controls, bidirectional controls and zero-width characters, built from code points so
// this file holds none of them itself.
const UNSAFE = new RegExp(
  "[" +
    [
      [0x00, 0x08],
      [0x0b, 0x1f],
      [0x7f, 0x9f],
      [0x200b, 0x200f],
      [0x202a, 0x202e],
      [0x2060, 0x2069],
      [0xfeff, 0xfeff],
    ]
      .map(([a, b]) => `\\u{${a!.toString(16)}}-\\u{${b!.toString(16)}}`)
      .join("") +
    "]",
  "gu",
);

/** One line of safe text, clipped. Report text is data for a person to read, never for the engine. */
export const clean = (s: unknown, max = 200): string =>
  String(s ?? "")
    .normalize("NFKC")
    .replace(UNSAFE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

const make = (
  scanner: ScannerId,
  id: string,
  severity: Severity,
  title: string,
  where: string,
  fixedIn?: string,
): NormalizedFinding => {
  const f: NormalizedFinding = {
    scanner,
    id: clean(id, 80) || "unknown",
    severity,
    title: clean(title, 200) || clean(id, 80) || "untitled",
    where: clean(where, 300),
    fingerprint: createHash("sha256")
      .update(canonicalJson([scanner, clean(id, 80), clean(where, 300)]))
      .digest("hex"),
  };
  const fix = clean(fixedIn, 80);
  if (fix) f.fixedIn = fix;
  return f;
};

const loose = z.looseObject;
const opt = <T extends z.ZodType>(t: T) => t.nullish();

// ---------------------------------------------------------------- trivy (JSON, schema version 2)
const TrivyReport = loose({
  Results: opt(
    z.array(
      loose({
        Target: z.string(),
        Vulnerabilities: opt(
          z.array(
            loose({
              VulnerabilityID: z.string(),
              PkgName: opt(z.string()),
              InstalledVersion: opt(z.string()),
              FixedVersion: opt(z.string()),
              Severity: opt(z.string()),
              Title: opt(z.string()),
            }),
          ),
        ),
        Misconfigurations: opt(
          z.array(
            loose({
              ID: z.string(),
              Title: opt(z.string()),
              Severity: opt(z.string()),
              CauseMetadata: opt(loose({ StartLine: opt(z.number()) })),
            }),
          ),
        ),
        Secrets: opt(
          z.array(
            loose({
              RuleID: z.string(),
              Title: opt(z.string()),
              Severity: opt(z.string()),
              StartLine: opt(z.number()),
            }),
          ),
        ),
      }),
    ),
  ),
});

const TRIVY: Record<string, Severity> = {
  CRITICAL: "critical",
  HIGH: "high",
  MEDIUM: "medium",
  LOW: "low",
  UNKNOWN: "info",
};

function parseTrivy(raw: unknown): Omit<ScanParse, "scanner" | "truncated"> {
  const r = TrivyReport.parse(raw);
  const findings: NormalizedFinding[] = [];
  for (const res of r.Results ?? []) {
    for (const v of res.Vulnerabilities ?? []) {
      findings.push(
        make(
          "trivy",
          v.VulnerabilityID,
          TRIVY[v.Severity ?? ""] ?? "info",
          v.Title || `${v.PkgName ?? "package"} ${v.VulnerabilityID}`,
          `${v.PkgName ?? res.Target}@${v.InstalledVersion ?? "?"}`,
          v.FixedVersion ?? undefined,
        ),
      );
    }
    for (const m of res.Misconfigurations ?? []) {
      const line = m.CauseMetadata?.StartLine;
      findings.push(
        make(
          "trivy",
          m.ID,
          TRIVY[m.Severity ?? ""] ?? "info",
          m.Title ?? m.ID,
          line ? `${res.Target}:${line}` : res.Target,
        ),
      );
    }
    // A secret finding keeps the rule and the place. The matched text is never read.
    for (const s of res.Secrets ?? []) {
      findings.push(
        make(
          "trivy",
          s.RuleID,
          TRIVY[s.Severity ?? ""] ?? "high",
          s.Title ?? s.RuleID,
          s.StartLine ? `${res.Target}:${s.StartLine}` : res.Target,
        ),
      );
    }
  }
  return { findings, warnings: [] };
}

// ---------------------------------------------------------------- semgrep (JSON)
const SemgrepReport = loose({
  results: z.array(
    loose({
      check_id: z.string(),
      path: z.string(),
      start: opt(loose({ line: opt(z.number()) })),
      extra: opt(loose({ message: opt(z.string()), severity: opt(z.string()) })),
    }),
  ),
  errors: opt(z.array(z.unknown())),
});

const SEMGREP: Record<string, Severity> = { ERROR: "high", WARNING: "medium", INFO: "low" };

function parseSemgrep(raw: unknown): Omit<ScanParse, "scanner" | "truncated"> {
  const r = SemgrepReport.parse(raw);
  const findings = r.results.map((x) =>
    make(
      "semgrep",
      x.check_id,
      SEMGREP[(x.extra?.severity ?? "").toUpperCase()] ?? "info",
      x.extra?.message ?? x.check_id,
      x.start?.line ? `${x.path}:${x.start.line}` : x.path,
    ),
  );
  const warnings = r.errors?.length
    ? [`semgrep reported ${r.errors.length} error(s): the scan may be incomplete`]
    : [];
  return { findings, warnings };
}

// ---------------------------------------------------------------- gitleaks (JSON array)
const GitleaksReport = z.array(
  loose({
    RuleID: z.string(),
    Description: opt(z.string()),
    File: z.string(),
    StartLine: opt(z.number()),
    Commit: opt(z.string()),
    Secret: opt(z.string()),
  }),
);

function parseGitleaks(raw: unknown): Omit<ScanParse, "scanner" | "truncated"> {
  const r = GitleaksReport.parse(raw);
  const findings = r.map((x) =>
    make(
      "gitleaks",
      x.RuleID,
      "high",
      x.Description ?? x.RuleID,
      `${x.File}${x.StartLine ? `:${x.StartLine}` : ""}${x.Commit ? ` @${clean(x.Commit, 12)}` : ""}`,
    ),
  );
  // Only the rule and the place are kept. A raw report that still holds values is a leak on disk.
  const raw_ = r.filter((x) => x.Secret && x.Secret.toUpperCase() !== "REDACTED").length;
  const warnings = raw_
    ? [
        `${raw_} finding(s) in the raw gitleaks report hold unredacted secret values: run the sidecar with redaction and delete the raw report`,
      ]
    : [];
  return { findings, warnings };
}

// ---------------------------------------------------------------- ZAP (traditional JSON report)
const ZapReport = loose({
  site: z.array(
    loose({
      "@name": opt(z.string()),
      alerts: opt(
        z.array(
          loose({
            pluginid: opt(z.string()),
            alertRef: opt(z.string()),
            alert: z.string(),
            riskcode: z.union([z.string(), z.number()]),
            instances: opt(z.array(loose({ uri: opt(z.string()), method: opt(z.string()) }))),
          }),
        ),
      ),
    }),
  ),
});

const ZAP: Record<string, Severity> = { "3": "high", "2": "medium", "1": "low", "0": "info" };

function parseZap(raw: unknown): Omit<ScanParse, "scanner" | "truncated"> {
  const r = ZapReport.parse(raw);
  const findings: NormalizedFinding[] = [];
  for (const site of r.site) {
    for (const a of site.alerts ?? []) {
      const first = a.instances?.[0]?.uri ?? site["@name"] ?? "";
      findings.push(
        make(
          "zap",
          a.alertRef ?? a.pluginid ?? a.alert,
          ZAP[String(a.riskcode)] ?? "info",
          a.alert,
          first,
        ),
      );
    }
  }
  return { findings, warnings: [] };
}

const PARSERS: Record<ScannerId, (raw: unknown) => Omit<ScanParse, "scanner" | "truncated">> = {
  trivy: parseTrivy,
  semgrep: parseSemgrep,
  gitleaks: parseGitleaks,
  zap: parseZap,
};

/** Read one scanner's JSON report. Anything unexpected is a `ScannerError`, never a partial result. */
export function parseScannerOutput(scanner: ScannerId, text: string): ScanParse {
  if (Buffer.byteLength(text) > MAX_REPORT_BYTES) {
    throw new ScannerError(
      "too-large",
      `${scanner} report is larger than ${MAX_REPORT_BYTES} bytes`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ScannerError("bad-json", `${scanner} report is not JSON`);
  }
  let out: Omit<ScanParse, "scanner" | "truncated">;
  try {
    out = PARSERS[scanner](raw);
  } catch (e) {
    const where = e instanceof z.ZodError ? ` at ${e.issues[0]?.path.join(".") || "root"}` : "";
    throw new ScannerError("bad-shape", `${scanner} report has an unexpected shape${where}`);
  }
  // Same order every time, so a report and its re-run compare equal.
  const sorted = [...out.findings].sort(
    (a, b) =>
      SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity) ||
      (a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0),
  );
  return {
    scanner,
    findings: sorted.slice(0, MAX_FINDINGS),
    warnings: out.warnings,
    truncated: sorted.length > MAX_FINDINGS,
  };
}

export const summarize = (findings: readonly NormalizedFinding[]): Record<Severity, number> => {
  const counts = { info: 0, low: 0, medium: 0, high: 0, critical: 0 };
  for (const f of findings) counts[f.severity]++;
  return counts;
};

export const atOrAbove = (
  findings: readonly NormalizedFinding[],
  min: Severity,
): NormalizedFinding[] =>
  findings.filter((f) => SEVERITIES.indexOf(f.severity) >= SEVERITIES.indexOf(min));

// ---------------------------------------------------------------- tools and pins
export interface ScannerTool {
  scanner: ScannerId;
  /** Passive tools read; an active scan sends attack traffic to a live target. */
  mode: "passive" | "active";
  spec: ToolSpec;
}

const tool = (
  scanner: ScannerId,
  mode: ScannerTool["mode"],
  name: string,
  actionClass: ActionClass,
  description: string,
): ScannerTool => ({
  scanner,
  mode,
  spec: ToolSpec.parse({
    name,
    description,
    actionClass,
    inputSchema: {
      type: "object",
      properties: { target: { type: "string", description: "Workspace path or target name." } },
      required: ["target"],
      additionalProperties: false,
    },
  }),
});

/**
 * The tools the runtime registers for the scanner sidecars. Passive scans read the workspace and
 * write a report there. The active scan is a reserved action: its class is `irreversible`, so the
 * gateway needs a human-approved card and a receipt for every call, and a tainted run loses it. The
 * Security ceiling does not list `irreversible`, so no role can hold it until the user adds it.
 */
export const SCANNER_TOOLS: readonly ScannerTool[] = [
  tool(
    "trivy",
    "passive",
    "scan.trivy",
    "write-local",
    "Scan dependencies, images and configuration with trivy and save the report.",
  ),
  tool(
    "semgrep",
    "passive",
    "scan.semgrep",
    "write-local",
    "Scan source with semgrep rules and save the report.",
  ),
  tool(
    "gitleaks",
    "passive",
    "scan.gitleaks",
    "write-local",
    "Look for committed secrets with gitleaks, redacted, and save the report.",
  ),
  tool(
    "zap",
    "passive",
    "scan.zap-baseline",
    "write-local",
    "Run the ZAP baseline (passive) scan against a staging target and save the report.",
  ),
  tool(
    "zap",
    "active",
    "scan.zap-active",
    "irreversible",
    "Run an active ZAP scan against a live target. Needs an approved card for every call.",
  ),
];

export const SidecarPin = z.strictObject({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  sha256: Sha256Hex,
});
export type SidecarPin = z.infer<typeof SidecarPin>;
export type SidecarPins = Partial<Record<ScannerId, SidecarPin>>;

/**
 * A scanner runs only at a version and image digest the user pinned. The pack ships no pins: a
 * digest is a fact about a build someone verified, and it is not ours to invent. Without a valid
 * pin the runtime must not start the sidecar.
 */
export function requirePin(scanner: ScannerId, pins: SidecarPins): SidecarPin {
  const parsed = SidecarPin.safeParse(pins[scanner]);
  if (!parsed.success)
    throw new ScannerError(
      "unpinned",
      `${scanner} has no pinned version and digest; it will not run`,
    );
  return parsed.data;
}
