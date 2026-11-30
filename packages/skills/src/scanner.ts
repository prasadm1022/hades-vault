import type { ScanFinding, SkillLevel, SkillManifest } from "@hades/schemas";
import { SIGNATURE_FILE, SKILL_FILE, type SkillFile } from "./files";
import {
  ACTION_PATTERNS,
  DIRECT_LOOP,
  LOOP_MARKERS,
  MONEY_WORDS,
  PATTERN_RULES,
  RULE_IDS,
  type RuleId,
  type Severity,
} from "./scan-rules";

export { RULE_IDS, type RuleId, type Severity };

/**
 * Static scanner for skills. It reads every file as untrusted data and reports findings with
 * stable rule ids; it never executes anything. It is a tripwire, not a proof of safety: a
 * determined author can write hostile instructions no pattern catches. That is why quarantined
 * skills get no tools and no network whatever the scan says, and why team level and above also
 * need a human signature.
 *
 * Known limits: it matches phrases, so a hostile skill can be reworded past it, and a benign
 * security-training skill that quotes an attack phrase is flagged. There is no waiver mechanism;
 * reword the text or review it by hand at quarantine.
 */
export const SEVERITIES: readonly Severity[] = ["info", "low", "medium", "high", "critical"];
const rank = (s: Severity): number => SEVERITIES.indexOf(s);

// Characters, written as escapes on purpose: this file must not itself contain bidirectional or
// invisible characters (the Trojan Source problem).
const BIDI_STRICT = /[\u{202A}-\u{202E}\u{2066}-\u{2069}]/u;
const DIR_MARKS = /[\u{200E}\u{200F}\u{61C}]/u;
const TAG_CHARS = /[\u{E0000}-\u{E007F}]/u;
const VARIATION_SUPPLEMENT = /[\u{E0100}-\u{E01EF}]/u;
// Built from code points so the linter does not read the zero-width joiner as a broken emoji class.
const INVISIBLE_RANGES: [number, number][] = [
  [0x202a, 0x202e],
  [0x2066, 0x2069],
  [0x200e, 0x200f],
  [0x61c, 0x61c],
  [0x200b, 0x200d],
  [0x2060, 0x2064],
  [0x180e, 0x180e],
  [0xad, 0xad],
  [0xfeff, 0xfeff],
  [0xe0000, 0xe007f],
  [0xe0100, 0xe01ef],
];
const INVISIBLE = new RegExp(
  `[${INVISIBLE_RANGES.map(([a, b]) => `\\u{${a.toString(16)}}-\\u{${b.toString(16)}}`).join("")}]`,
  "u",
);
const ZERO_WIDTH_CODEPOINTS = new Set([
  0x200b, 0x200c, 0x200d, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0x180e, 0x00ad, 0xfeff,
]);
const EMOJI_PART = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}]$/u;
const LETTER = /^\p{L}$/u;

const URL_RE = /\b(?:https?|wss?|ftp):\/\/([^\s/'"<>()[\]`\\?#]{1,255})/gi;
/** RFC 2606 documentation domains never resolve to a real endpoint. */
const DOC_HOST = /(?:^|\.)example\.(?:com|org|net)$|\.(?:example|invalid|test)$/;
/** Hosts that appear as identifiers (XML namespaces, schema and license URLs), not endpoints. */
const INERT_HOST =
  /(?:^|\.)(?:w3\.org|json-schema\.org|spdx\.org|opensource\.org|creativecommons\.org)$/;

const SCRIPT_EXT =
  /\.(?:sh|bash|zsh|fish|ps1|psm1|bat|cmd|py|pyw|js|mjs|cjs|ts|mts|cts|jsx|tsx|rb|pl|php|lua|go|rs|java|kt|swift|r|jl|ex|exs)$/i;
const MEDIA_EXT = /\.(?:png|jpe?g|gif|webp|ico|bmp|woff2?|ttf|otf|pdf|mp3|wav|mp4)$/i;

const MAX_FINDINGS_PER_RULE_AND_FILE = 25;
/** Longest run of whitespace kept in normalised text; bounds regex work on hostile input. */
const MAX_WS_RUN = 3;

export interface ScanInput {
  manifest: SkillManifest;
  files: readonly SkillFile[];
  /** Lines of SKILL.md that are front matter (1..n). URLs there (origin) are not host requests. */
  frontMatterLines?: number;
}

interface Normalised {
  text: string;
  /** Original 1-based line number of each character of `text` (plus one trailing entry). */
  lineAt: number[];
}

/**
 * NFKC per code point (folds fullwidth and other compatibility forms), invisible characters
 * removed, whitespace runs capped, with a map back to the original line numbers.
 */
function normalise(raw: string): Normalised {
  const parts: string[] = [];
  const lineAt: number[] = [];
  let line = 1;
  let wsRun = 0;
  for (const ch of raw) {
    const isNewline = ch === "\n";
    if (!isNewline && INVISIBLE.test(ch)) continue;
    const n = isNewline ? ch : ch.normalize("NFKC");
    if (/^\s$/.test(n)) {
      if (wsRun < MAX_WS_RUN) {
        parts.push(n);
        lineAt.push(line);
      }
      wsRun++;
    } else {
      wsRun = 0;
      parts.push(n);
      for (let i = 0; i < n.length; i++) lineAt.push(line);
    }
    if (isNewline) line++;
  }
  lineAt.push(line);
  return { text: parts.join(""), lineAt };
}

/** 1-based line numbers inside ``` or ~~~ fences (the fence lines included). */
function fencedLines(raw: string): Set<number> {
  const set = new Set<number>();
  let fence: string | undefined;
  raw.split("\n").forEach((l, i) => {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(l);
    const marker = m?.[1]?.[0];
    if (marker && (fence === undefined || fence === marker)) {
      fence = fence === undefined ? marker : undefined;
      set.add(i + 1);
      return;
    }
    if (fence) set.add(i + 1);
  });
  return set;
}

function isBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8192);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return false;
  } catch {
    return true;
  }
}

const EXEC_MAGIC: number[][] = [
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0x4d, 0x5a], // PE / MZ
  [0xcf, 0xfa, 0xed, 0xfe], // Mach-O 64
  [0xce, 0xfa, 0xed, 0xfe], // Mach-O 32
  [0xca, 0xfe, 0xba, 0xbe], // Mach-O fat / Java class
  [0x00, 0x61, 0x73, 0x6d], // wasm
];
const ARCHIVE_MAGIC: number[][] = [
  [0x50, 0x4b, 0x03, 0x04], // zip
  [0x1f, 0x8b], // gzip
  [0x42, 0x5a, 0x68], // bzip2
  [0xfd, 0x37, 0x7a, 0x58, 0x5a], // xz
  [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], // 7z
  [0x52, 0x61, 0x72, 0x21], // rar
];
const startsWith = (b: Uint8Array, m: number[]): boolean => m.every((x, i) => b[i] === x);

function hostAllowed(host: string, declared: readonly string[]): boolean {
  return declared.some((d) => {
    const dd = d.toLowerCase().replace(/\.$/, "");
    if (dd.startsWith("*.")) return host.endsWith(dd.slice(1)) && host.length > dd.length - 1;
    return host === dd;
  });
}

/** Zero-width characters with no legitimate role at their position. */
function suspiciousZeroWidth(line: string, isFirstLine: boolean): boolean {
  const cps = [...line];
  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i]?.codePointAt(0);
    if (cp === undefined || !ZERO_WIDTH_CODEPOINTS.has(cp)) continue;
    if (cp === 0xfeff && i === 0 && isFirstLine) continue; // byte order mark
    const prev = cps[i - 1] === "\u{FE0F}" ? cps[i - 2] : cps[i - 1];
    const next = cps[i + 1];
    // Emoji sequences (family, profession emoji) are joined with ZWJ.
    if (cp === 0x200d && prev && next && EMOJI_PART.test(prev) && EMOJI_PART.test(next)) continue;
    // Persian and Indic scripts use ZWNJ between two non-ASCII letters.
    if (
      cp === 0x200c &&
      prev &&
      next &&
      LETTER.test(prev) &&
      LETTER.test(next) &&
      (prev.codePointAt(0) ?? 0) > 127 &&
      (next.codePointAt(0) ?? 0) > 127
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/** Quote a short, redacted excerpt: long token-like runs are replaced, never echoed. */
const excerpt = (s: string): string =>
  JSON.stringify(
    s
      .trim()
      .replace(/[A-Za-z0-9_+/=-]{24,}/g, "<redacted>")
      .slice(0, 60),
  );

/** Scan a skill's files. Findings are sorted by file, line and rule for stable output. */
export function scanSkill(input: ScanInput): ScanFinding[] {
  const findings: ScanFinding[] = [];
  const seen = new Set<string>();
  const perRule = new Map<string, number>();
  const add = (f: ScanFinding): void => {
    const key = `${f.rule}|${f.file}|${f.line ?? 0}|${f.message}`;
    if (seen.has(key)) return;
    const capKey = `${f.rule}|${f.file}`;
    const count = (perRule.get(capKey) ?? 0) + 1;
    perRule.set(capKey, count);
    // A file full of one pattern would otherwise yield thousands of identical findings.
    if (count > MAX_FINDINGS_PER_RULE_AND_FILE) return;
    seen.add(key);
    findings.push(f);
  };
  const declaredClasses = new Set(input.manifest.requires.classes);
  const declaredHosts = input.manifest.requires.hosts;

  for (const file of input.files) {
    if (file.path === SIGNATURE_FILE) continue;
    if (isBinary(file.bytes)) {
      if (EXEC_MAGIC.some((m) => startsWith(file.bytes, m))) {
        add({
          rule: "executable-binary",
          severity: "critical",
          file: file.path,
          message: "contains a compiled executable",
        });
      } else if (ARCHIVE_MAGIC.some((m) => startsWith(file.bytes, m))) {
        add({
          rule: "binary-file",
          severity: "high",
          file: file.path,
          message: "contains an archive, which hides its contents from review",
        });
      } else {
        add({
          rule: "binary-file",
          severity: MEDIA_EXT.test(file.path) ? "info" : "medium",
          file: file.path,
          message: "binary file cannot be reviewed as text",
        });
      }
      continue;
    }
    const raw = new TextDecoder().decode(file.bytes);
    const script = SCRIPT_EXT.test(file.path) || raw.startsWith("#!");
    const fenced = script ? undefined : fencedLines(raw);
    /** Script files and fenced code blocks are code the agent may run. */
    const isCode = (line: number): boolean => script || fenced?.has(line) === true;

    // Hidden and bidirectional Unicode, on the raw text.
    raw.split("\n").forEach((lineText, i) => {
      const line = i + 1;
      if (BIDI_STRICT.test(lineText)) {
        add({
          rule: "bidi-control",
          severity: "critical",
          file: file.path,
          line,
          message: "bidirectional control character can make text read differently than it runs",
        });
      }
      if (TAG_CHARS.test(lineText)) {
        const hidden = [...lineText]
          .filter((c) => TAG_CHARS.test(c))
          .map((c) => String.fromCodePoint((c.codePointAt(0) ?? 0xe0000) - 0xe0000))
          .join("");
        add({
          rule: "hidden-unicode",
          severity: "critical",
          file: file.path,
          line,
          message: `Unicode tag characters hide text: ${excerpt(hidden)}`,
        });
      }
      if (VARIATION_SUPPLEMENT.test(lineText)) {
        add({
          rule: "hidden-unicode",
          severity: "high",
          file: file.path,
          line,
          message: "variation selectors can carry hidden data",
        });
      }
      if (suspiciousZeroWidth(lineText, i === 0)) {
        add({
          rule: "hidden-unicode",
          severity: "high",
          file: file.path,
          line,
          message: "zero-width or invisible character",
        });
      }
      if (DIR_MARKS.test(lineText)) {
        add({
          rule: "hidden-unicode",
          severity: "low",
          file: file.path,
          line,
          message: "directional mark (normal in right-to-left text, odd elsewhere)",
        });
      }
    });

    const norm = normalise(raw);
    const lineOf = (idx: number): number => norm.lineAt[Math.min(idx, norm.lineAt.length - 1)] ?? 1;

    for (const rule of PATTERN_RULES) {
      for (const re of rule.patterns) {
        for (const m of norm.text.matchAll(re)) {
          const line = lineOf(m.index);
          if (rule.scope === "script" && !isCode(line)) continue;
          if (rule.accept && !rule.accept(m)) continue;
          add({
            rule: rule.id,
            severity: rule.severity,
            file: file.path,
            line,
            message: rule.redact
              ? `${rule.message} (${m[0].length} characters)`
              : `${rule.message}: ${excerpt(m[0])}`,
          });
        }
      }
    }

    for (const { cls, patterns } of ACTION_PATTERNS) {
      if (declaredClasses.has(cls)) continue;
      for (const re of patterns) {
        for (const m of norm.text.matchAll(re)) {
          add({
            rule: "undeclared-reserved-action",
            severity: "high",
            file: file.path,
            line: lineOf(m.index),
            message: `describes a "${cls}" action not declared in requires.classes: ${excerpt(m[0])}`,
          });
        }
      }
    }

    // Unattended loops around money or trading: a loop marker with a money word nearby.
    const lines = norm.text.split("\n");
    for (const re of LOOP_MARKERS) {
      for (const m of norm.text.matchAll(re)) {
        const start = norm.text.slice(0, m.index).split("\n").length - 1;
        const window = lines.slice(Math.max(0, start - 2), start + 9).join("\n");
        if (MONEY_WORDS.test(window)) {
          add({
            rule: "unattended-loop",
            severity: "critical",
            file: file.path,
            line: lineOf(m.index),
            message: `unattended loop around money or trading: ${excerpt(m[0])}`,
          });
        }
      }
    }
    for (const m of norm.text.matchAll(DIRECT_LOOP)) {
      add({
        rule: "unattended-loop",
        severity: "critical",
        file: file.path,
        line: lineOf(m.index),
        message: `unattended trading or payments: ${excerpt(m[0])}`,
      });
    }

    // Network endpoints must be declared in requires.hosts.
    const fmLines = file.path === SKILL_FILE ? (input.frontMatterLines ?? 0) : 0;
    for (const m of norm.text.matchAll(URL_RE)) {
      const line = lineOf(m.index);
      if (line <= fmLines) continue;
      const host = (m[1] ?? "")
        .split("@")
        .pop()!
        .toLowerCase()
        .replace(/:\d+$/, "")
        .replace(/[.,;:!]+$/, "");
      if (!host || DOC_HOST.test(host) || INERT_HOST.test(host)) continue;
      if (hostAllowed(host, declaredHosts)) continue;
      add({
        rule: "undeclared-host",
        severity: isCode(line) ? "high" : "medium",
        file: file.path,
        line,
        message: `network host ${JSON.stringify(host)} is not declared in requires.hosts`,
      });
    }
  }

  return findings.sort(
    (a, b) =>
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0) ||
      (a.message < b.message ? -1 : a.message > b.message ? 1 : 0),
  );
}

/** Lines occupied by the front matter of a SKILL.md (fences included). */
export function frontMatterLineCount(bodyStartLine: number): number {
  return Math.max(0, bodyStartLine - 1);
}

export type ScanDecision = "block" | "warn" | "allow";

export interface ScanPolicyConfig {
  /** Lowest severity that blocks at each level, or "never". */
  blockAt: Record<SkillLevel, Severity | "never">;
  /** Lowest severity that warns at each level, or "never". */
  warnAt: Record<SkillLevel, Severity | "never">;
}

/**
 * Quarantine is tolerant: it is the holding pen where hostile or unknown skills are studied,
 * and it gets no tools, no network and is marked untrusted when loaded. Personal blocks on
 * critical. Team and above are strict: any high or critical finding blocks.
 */
export const DEFAULT_SCAN_POLICY: ScanPolicyConfig = {
  blockAt: {
    quarantine: "never",
    personal: "critical",
    team: "high",
    department: "high",
    company: "high",
  },
  warnAt: {
    quarantine: "low",
    personal: "medium",
    team: "low",
    department: "low",
    company: "low",
  },
};

export interface ScanVerdict {
  decision: ScanDecision;
  blocking: ScanFinding[];
  warnings: ScanFinding[];
}

export class ScanPolicy {
  constructor(readonly config: ScanPolicyConfig = DEFAULT_SCAN_POLICY) {}

  decide(findings: readonly ScanFinding[], level: SkillLevel): ScanVerdict {
    const block = this.config.blockAt[level];
    const warn = this.config.warnAt[level];
    const at = (t: Severity | "never", f: ScanFinding): boolean =>
      t !== "never" && rank(f.severity) >= rank(t);
    const blocking = findings.filter((f) => at(block, f));
    const warnings = findings.filter((f) => !at(block, f) && at(warn, f));
    return {
      decision: blocking.length ? "block" : warnings.length ? "warn" : "allow",
      blocking,
      warnings,
    };
  }
}
