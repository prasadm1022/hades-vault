import { isReserved } from "@hades/schemas";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MAX_FINDINGS,
  SCANNER_TOOLS,
  SCANNERS,
  ScannerError,
  atOrAbove,
  clean,
  grantViolation,
  parseScannerOutput,
  requirePin,
  summarize,
} from "../src/index";

// Hand-written sample reports in the shape each scanner writes. The SENTINEL strings stand for
// values that must never come out of an adapter: matched secrets, source lines, attack strings.
const SENTINEL = "sentinel-do-not-copy-7731";

const trivy = {
  SchemaVersion: 2,
  ArtifactName: ".",
  Results: [
    {
      Target: "package-lock.json",
      Class: "lang-pkgs",
      Type: "npm",
      Vulnerabilities: [
        {
          VulnerabilityID: "CVE-2099-0001",
          PkgName: "left-pad",
          InstalledVersion: "1.0.0",
          FixedVersion: "1.0.2",
          Severity: "HIGH",
          Title: "Prototype pollution in left-pad",
        },
        {
          VulnerabilityID: "CVE-2099-0002",
          PkgName: "tiny-lib",
          InstalledVersion: "0.3.1",
          Severity: "LOW",
          Title: "Minor information leak",
        },
        {
          VulnerabilityID: "CVE-2099-0003",
          PkgName: "odd-lib",
          InstalledVersion: "2.0.0",
          Severity: "UNKNOWN",
        },
      ],
    },
    {
      Target: "Dockerfile",
      Misconfigurations: [
        {
          ID: "DS002",
          Title: "Image user should not be root",
          Severity: "MEDIUM",
          CauseMetadata: { StartLine: 7 },
        },
      ],
      Secrets: [
        {
          RuleID: "generic-secret",
          Title: "Generic secret",
          Severity: "CRITICAL",
          StartLine: 12,
          Match: SENTINEL,
          Code: { Lines: [{ Content: SENTINEL }] },
        },
      ],
    },
  ],
};

const semgrep = {
  version: "1.0.0",
  results: [
    {
      check_id: "js.sql-injection",
      path: "src/db.js",
      start: { line: 40, col: 3 },
      extra: { message: "Query built from user input", severity: "ERROR", lines: SENTINEL },
    },
    {
      check_id: "js.weak-hash",
      path: "src/hash.js",
      start: { line: 8 },
      extra: { message: "MD5 is weak", severity: "WARNING", lines: SENTINEL },
    },
    { check_id: "js.todo", path: "src/a.js", extra: { severity: "INFO" } },
  ],
  errors: [{ code: 3, message: "could not parse a file" }],
};

const gitleaks = [
  {
    RuleID: "generic-api-key",
    Description: "Generic API Key",
    File: "config/app.js",
    StartLine: 12,
    Commit: "0123456789abcdef0123",
    Secret: "REDACTED",
    Match: SENTINEL,
    Author: "someone",
    Email: "someone@example.com",
    Message: SENTINEL,
  },
];

const zap = {
  "@programName": "ZAP",
  site: [
    {
      "@name": "https://staging.example.com",
      alerts: [
        {
          pluginid: "10038",
          alertRef: "10038-1",
          alert: "Content Security Policy Header Not Set",
          riskcode: "2",
          instances: [
            {
              uri: "https://staging.example.com/",
              method: "GET",
              evidence: SENTINEL,
              attack: SENTINEL,
            },
          ],
          desc: SENTINEL,
        },
        {
          pluginid: "10021",
          alert: "X-Content-Type-Options Header Missing",
          riskcode: "1",
          instances: [],
        },
        { pluginid: "90001", alert: "Informational note", riskcode: 0 },
        {
          pluginid: "40012",
          alert: "Cross Site Scripting (Reflected)",
          riskcode: "3",
          instances: [{ uri: "https://staging.example.com/search", method: "GET" }],
        },
      ],
    },
  ],
};

const text = (o: unknown) => JSON.stringify(o);

describe("scanner adapters parse sample reports", () => {
  it("trivy: vulnerabilities, misconfigurations and secrets, without the matched text", () => {
    const r = parseScannerOutput("trivy", text(trivy));
    expect(r.findings.map((f) => [f.id, f.severity])).toEqual([
      ["generic-secret", "critical"],
      ["CVE-2099-0001", "high"],
      ["DS002", "medium"],
      ["CVE-2099-0002", "low"],
      ["CVE-2099-0003", "info"],
    ]);
    const high = r.findings.find((f) => f.id === "CVE-2099-0001")!;
    expect(high).toMatchObject({ where: "left-pad@1.0.0", fixedIn: "1.0.2", scanner: "trivy" });
    expect(r.findings.find((f) => f.id === "DS002")?.where).toBe("Dockerfile:7");
    expect(JSON.stringify(r)).not.toContain(SENTINEL);
  });

  it("semgrep: severities map, source lines are dropped and a partial scan is flagged", () => {
    const r = parseScannerOutput("semgrep", text(semgrep));
    expect(r.findings.map((f) => [f.id, f.severity, f.where])).toEqual([
      ["js.sql-injection", "high", "src/db.js:40"],
      ["js.weak-hash", "medium", "src/hash.js:8"],
      ["js.todo", "low", "src/a.js"],
    ]);
    expect(r.warnings[0]).toMatch(/incomplete/);
    expect(JSON.stringify(r)).not.toContain(SENTINEL);
  });

  it("gitleaks: keeps the rule and the place, never the secret, author or message", () => {
    const r = parseScannerOutput("gitleaks", text(gitleaks));
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({
      id: "generic-api-key",
      severity: "high",
      where: "config/app.js:12 @0123456789ab",
    });
    expect(r.warnings).toEqual([]);
    const out = JSON.stringify(r);
    for (const leak of [SENTINEL, "someone"]) expect(out).not.toContain(leak);
  });

  it("gitleaks: a raw report that still holds secret values is flagged, and the values are not copied", () => {
    const raw = [{ ...gitleaks[0], Secret: SENTINEL }];
    const r = parseScannerOutput("gitleaks", text(raw));
    expect(r.warnings[0]).toMatch(/unredacted secret values/);
    expect(JSON.stringify(r)).not.toContain(SENTINEL);
  });

  it("zap: risk codes map, the first instance is the place, evidence and attacks are dropped", () => {
    const r = parseScannerOutput("zap", text(zap));
    expect(r.findings.map((f) => [f.severity, f.title, f.where])).toEqual([
      ["high", "Cross Site Scripting (Reflected)", "https://staging.example.com/search"],
      ["medium", "Content Security Policy Header Not Set", "https://staging.example.com/"],
      ["low", "X-Content-Type-Options Header Missing", "https://staging.example.com"],
      ["info", "Informational note", "https://staging.example.com"],
    ]);
    expect(JSON.stringify(r)).not.toContain(SENTINEL);
  });

  it("summarises and filters by severity, and a re-run of the same report gives the same findings", () => {
    const a = parseScannerOutput("trivy", text(trivy));
    const b = parseScannerOutput(
      "trivy",
      text({ ...trivy, Results: [...trivy.Results].reverse() }),
    );
    expect(b.findings).toEqual(a.findings);
    expect(summarize(a.findings)).toEqual({ info: 1, low: 1, medium: 1, high: 1, critical: 1 });
    expect(atOrAbove(a.findings, "high").map((f) => f.severity)).toEqual(["critical", "high"]);
    expect(new Set(a.findings.map((f) => f.fingerprint)).size).toBe(a.findings.length);
  });

  it("an empty report is a clean result, not an error", () => {
    expect(parseScannerOutput("trivy", text({ SchemaVersion: 2 })).findings).toEqual([]);
    expect(parseScannerOutput("gitleaks", "[]").findings).toEqual([]);
    expect(parseScannerOutput("zap", text({ site: [] })).findings).toEqual([]);
  });
});

describe("scanner adapters fail closed on bad input", () => {
  const code = (scanner: (typeof SCANNERS)[number], body: string) => {
    try {
      parseScannerOutput(scanner, body);
      return "accepted";
    } catch (e) {
      return e instanceof ScannerError ? e.code : "other error";
    }
  };

  it("refuses text that is not JSON, the wrong shape and a report that is too large", () => {
    for (const s of SCANNERS) {
      expect(code(s, "<html>not json</html>")).toBe("bad-json");
      expect(code(s, "42")).toBe("bad-shape");
      expect(code(s, "x".repeat(8 * 1024 * 1024 + 1))).toBe("too-large");
    }
    expect(code("semgrep", text({ results: "nope" }))).toBe("bad-shape");
    expect(code("gitleaks", text({ RuleID: "x" }))).toBe("bad-shape");
    expect(code("zap", text({ site: [{ alerts: [{ riskcode: "2" }] }] }))).toBe("bad-shape");
  });

  it("cleans hostile text and caps the number of findings", () => {
    // Built from code points so this file holds no invisible or bidirectional character itself.
    const odd = [0x202e, 0x200b, 0x0000, 0x2066].map((c) => String.fromCodePoint(c));
    const evil = `Bad${odd[0]}thing${odd[2]} ${odd[1]}with${odd[3]}   spaces ${"x".repeat(500)}`;
    for (const c of odd) expect(clean(evil)).not.toContain(c);
    expect(clean(evil).length).toBeLessThanOrEqual(200);
    const many = {
      results: Array.from({ length: MAX_FINDINGS + 5 }, (_, i) => ({
        check_id: `r${i}`,
        path: "a.js",
        extra: { severity: "INFO" },
      })),
    };
    const r = parseScannerOutput("semgrep", text(many));
    expect(r.findings).toHaveLength(MAX_FINDINGS);
    expect(r.truncated).toBe(true);
    const hostile = parseScannerOutput(
      "semgrep",
      text({
        results: [{ check_id: evil, path: evil, extra: { message: evil, severity: "ERROR" } }],
      }),
    );
    for (const c of odd) expect(JSON.stringify(hostile)).not.toContain(c);
  });

  it("whatever the report says, a finding has a known severity and a hex fingerprint", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), fc.string(), (id, path, severity) => {
        const r = parseScannerOutput(
          "semgrep",
          text({ results: [{ check_id: id, path, extra: { severity, message: id } }] }),
        );
        return r.findings.every(
          (f) =>
            /^[a-f0-9]{64}$/.test(f.fingerprint) &&
            ["info", "low", "medium", "high", "critical"].includes(f.severity),
        );
      }),
      { numRuns: 100 },
    );
  });
});

describe("scanner tools and pins", () => {
  it("only the active scan is a reserved action, and no role can hold it", () => {
    for (const t of SCANNER_TOOLS) {
      expect(isReserved(t.spec.actionClass), t.spec.name).toBe(t.mode === "active");
    }
    const active = SCANNER_TOOLS.filter((t) => t.mode === "active");
    expect(active.map((t) => t.spec.name)).toEqual(["scan.zap-active"]);
    // The Security ceiling lists no reserved class, so a grant for it is above the ceiling.
    expect(
      grantViolation(
        { tool: "scan.zap-active", classes: ["irreversible"], constraints: {} },
        "security",
      )?.code,
    ).toBe("above-ceiling");
    expect(
      grantViolation({ tool: "scan.zap-active", classes: ["read"], constraints: {} }, "security"),
    ).toBeUndefined();
  });

  it("a scanner without a pinned version and digest does not run", () => {
    const pin = { version: "0.50.1", sha256: "a".repeat(64) };
    expect(requirePin("trivy", { trivy: pin })).toEqual(pin);
    for (const bad of [
      undefined,
      { version: "latest", sha256: pin.sha256 },
      { version: "0.50.1", sha256: "abc" },
      { ...pin, extra: 1 },
    ]) {
      expect(() => requirePin("trivy", { trivy: bad as never })).toThrow(ScannerError);
    }
    expect(() => requirePin("zap", { trivy: pin })).toThrow(/will not run/);
  });
});
