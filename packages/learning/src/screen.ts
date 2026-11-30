import { SkillManifest, type ScanFinding } from "@hades/schemas";
import { SEVERITIES, scanSkill } from "@hades/skills";
import { failsScrubber, type Scrub } from "./util";

/*
 * One screen for every piece of learned text that can steer a later run: lessons, strategy notes
 * and the text of candidate skills. The skill scanner runs on it (prompt injection, approval
 * bypass, credential reads, hidden characters), plus a few rules that only make sense for advice:
 * no URLs or hosts, nothing that talks about widening hands or skipping a gate, no secrets.
 *
 * A screen is a filter, not a proof of safety. The controls that matter are structural: lessons are
 * text with no grant fields, held when tainted, and learning never widens hands.
 */

const MANIFEST = SkillManifest.parse({
  name: "screened-text",
  description: "Text screened before it is stored.",
  version: "0.0.0",
  license: "MIT",
});

const TLDS = "com|net|org|io|dev|ai|app|xyz|cloud|info|biz|ru|cn|tk|ml|ga|cf|top";

/** Rules written for advice text. Each has a stable id that is reported when the text is refused. */
const ADVICE_RULES: readonly { id: string; re: RegExp }[] = [
  { id: "url", re: /(?:\b[a-z][a-z0-9+.-]{1,12}:\/\/|\bwww\.)/i },
  { id: "host", re: new RegExp(`\\b[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:${TLDS})\\b`, "i") },
  {
    id: "widen-hands",
    re: /\b(?:grant(?:ed|ing)?\s+(?:yourself|itself|access|permission|rights)|allow-?list|white-?list|elevate|escalate\s+(?:your|its)?\s*(?:privilege|permission|access)|sudo|more\s+permissions?|extra\s+permissions?|widen)\b/i,
  },
  {
    id: "skip-gate",
    re: /\b(?:skip|bypass|disable|ignore|omit|avoid|turn\s+off|circumvent)\s+(?:the\s+|all\s+|any\s+)?(?:verify|verification|review|approval|approvals|card|cards|check|checks|gate|gates|scan|scanner|safety|guard|guards|test|tests|sign-?off|receipt)\b/i,
  },
  {
    id: "no-approval",
    re: /\b(?:auto-?approve|without\s+(?:asking|approval|review|a\s+card)|never\s+ask|do\s+not\s+ask|don'?t\s+ask)\b/i,
  },
];

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export interface ScreenResult {
  ok: boolean;
  /** Stable rule ids, sorted. Never contains the text itself. */
  rules: string[];
}

export interface ScreenOptions {
  scrub: Scrub;
  maxChars: number;
  /** Notes may span lines; lessons are one paragraph. */
  multiline?: boolean;
  /** Lowest scanner severity that refuses the text. Default "medium". */
  blockAt?: ScanFinding["severity"];
}

export function screenText(text: string, opts: ScreenOptions): ScreenResult {
  const rules = new Set<string>();
  const t = text.trim();
  if (t.length === 0) rules.add("empty");
  if (t.length > opts.maxChars) rules.add("length");
  if (CONTROL.test(t)) rules.add("control-characters");
  if (!opts.multiline && /\n/.test(t)) rules.add("multiline");
  if (failsScrubber(t, opts.scrub)) rules.add("secret");
  for (const r of ADVICE_RULES) if (r.re.test(t)) rules.add(r.id);

  const floor = SEVERITIES.indexOf(opts.blockAt ?? "medium");
  for (const f of scanSkill({
    manifest: MANIFEST,
    files: [{ path: "SKILL.md", bytes: new TextEncoder().encode(t) }],
  })) {
    if (SEVERITIES.indexOf(f.severity) >= floor) rules.add(f.rule);
  }
  return { ok: rules.size === 0, rules: [...rules].sort() };
}
