import { createHash } from "node:crypto";
import { hostCovers } from "@hades/org";
import { Sha256Hex } from "@hades/schemas";
import { z } from "zod";

/**
 * The dossier format and the checker that verifies it. Every claim names the saved source text it
 * rests on and quotes it. The checker is plain code: it reads no network and asks no model, so a
 * claim passes only if its quote is really in the saved snapshot, the snapshot still has the hash it
 * was saved with, and every number in the claim appears in one of its quotes.
 *
 * What it does not do: judge whether a quote means what the claim says. The citation-checker role
 * reads the quote and the claim side by side for that, and a person reads the dossier.
 */
export const SourceId = z.string().regex(/^S\d{1,3}$/);

export const DossierSource = z.strictObject({
  id: SourceId,
  url: z.url().max(2000),
  title: z.string().trim().min(1).max(300),
  retrievedAt: z.iso.datetime({ offset: true }),
  /** Hash of the saved snapshot text, so a later edit to the snapshot is noticed. */
  sha256: Sha256Hex,
});

export const DossierCitation = z.strictObject({
  source: SourceId,
  /** Words copied from the snapshot. Long enough that matching one proves something. */
  quote: z.string().trim().min(12).max(500),
});

export const DossierClaim = z.strictObject({
  id: z.string().regex(/^C\d{1,4}$/),
  text: z.string().trim().min(1).max(600),
  citations: z.array(DossierCitation).min(1).max(5),
});

export const Dossier = z.strictObject({
  question: z.string().trim().min(1).max(500),
  claims: z.array(DossierClaim).min(1).max(200),
  sources: z.array(DossierSource).min(1).max(100),
  /** What could not be established. Not claims, so they carry no citation. */
  openQuestions: z.array(z.string().max(300)).max(30).default([]),
});
export type Dossier = z.infer<typeof Dossier>;

export type DossierProblemCode =
  | "schema"
  | "duplicate-id"
  | "unknown-source"
  | "missing-snapshot"
  | "snapshot-changed"
  | "quote-not-found"
  | "number-unsupported"
  | "host-not-allowed";

export interface DossierProblem {
  code: DossierProblemCode;
  claim?: string;
  source?: string;
  message: string;
}

export interface DossierCheck {
  ok: boolean;
  problems: DossierProblem[];
  claims: number;
  citations: number;
}

export interface DossierCheckOptions {
  /** Hosts sources may come from (exact or `*.suffix`). Left out, any host is accepted. */
  allowedHosts?: readonly string[];
}

/** Collapses whitespace and typographic quotes and dashes, so line wrapping cannot hide or fake a match. */
export function normaliseText(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐-―]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

export const sha256Text = (s: string): string =>
  createHash("sha256").update(s, "utf8").digest("hex");

/** Digit runs with their separators removed, so "1,200" and "1200" are the same number. */
const numbersIn = (s: string): string[] =>
  [...normaliseText(s).matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => m[0].replace(/,/g, ""));

/**
 * Verify a dossier against the snapshots the researcher saved (source id to full text).
 * Returns every problem found rather than stopping at the first, so a fix round can address them all.
 */
export function verifyDossier(
  raw: unknown,
  snapshots: Readonly<Record<string, string>>,
  opts: DossierCheckOptions = {},
): DossierCheck {
  const parsed = Dossier.safeParse(raw);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    return {
      ok: false,
      claims: 0,
      citations: 0,
      problems: [
        { code: "schema", message: `${i?.path.join(".") || "root"}: ${i?.message ?? "invalid"}` },
      ],
    };
  }
  const d = parsed.data;
  const problems: DossierProblem[] = [];
  const add = (p: DossierProblem): void => void problems.push(p);

  const sources = new Map<string, (typeof d.sources)[number]>();
  for (const s of d.sources) {
    if (sources.has(s.id))
      add({ code: "duplicate-id", source: s.id, message: `source ${s.id} is listed twice` });
    sources.set(s.id, s);
    if (opts.allowedHosts) {
      const host = new URL(s.url).hostname.toLowerCase();
      if (!opts.allowedHosts.some((h) => hostCovers(h, host))) {
        add({
          code: "host-not-allowed",
          source: s.id,
          message: `${host} is not an allowed source host`,
        });
      }
    }
    const text = snapshots[s.id];
    if (text === undefined) {
      add({ code: "missing-snapshot", source: s.id, message: `no saved snapshot for ${s.id}` });
    } else if (sha256Text(text) !== s.sha256) {
      add({
        code: "snapshot-changed",
        source: s.id,
        message: `snapshot ${s.id} does not match its hash`,
      });
    }
  }

  const seen = new Set<string>();
  let citations = 0;
  for (const c of d.claims) {
    if (seen.has(c.id))
      add({ code: "duplicate-id", claim: c.id, message: `claim ${c.id} is listed twice` });
    seen.add(c.id);
    const quotes: string[] = [];
    let allFound = true;
    for (const cite of c.citations) {
      citations++;
      const src = sources.get(cite.source);
      if (!src) {
        allFound = false;
        add({
          code: "unknown-source",
          claim: c.id,
          source: cite.source,
          message: `${cite.source} is not a listed source`,
        });
        continue;
      }
      const text = snapshots[cite.source];
      if (text === undefined) {
        allFound = false; // already reported once for the source
        continue;
      }
      if (!normaliseText(text).includes(normaliseText(cite.quote))) {
        allFound = false;
        add({
          code: "quote-not-found",
          claim: c.id,
          source: cite.source,
          message: `the quote for ${c.id} is not in ${cite.source}`,
        });
      } else {
        quotes.push(cite.quote);
      }
    }
    // A figure in a claim must come from words that really are in a source. Numbers in the
    // claim text but in none of its quotes are the usual shape of an invented statistic. A claim
    // that already failed above is not checked again, so one fault is reported once.
    const quoted = new Set(quotes.flatMap(numbersIn));
    for (const n of allFound ? numbersIn(c.text) : []) {
      if (!quoted.has(n)) {
        add({
          code: "number-unsupported",
          claim: c.id,
          message: `${n} in ${c.id} is not in any of its quotes`,
        });
      }
    }
  }
  return { ok: problems.length === 0, problems, claims: d.claims.length, citations };
}
