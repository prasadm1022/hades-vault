import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { normaliseText, sha256Text, verifyDossier, type DossierProblemCode } from "../src/index";

const TEXT = [
  "Acme Robotics was founded in 2011 and employs 1,200 people.",
  "The company reported revenue of 48 million dollars in fiscal 2024.",
  "It plans to open a second factory, subject to board approval.",
].join("\n");

const dossier = (over: Record<string, unknown> = {}) => ({
  question: "What is Acme Robotics?",
  sources: [
    {
      id: "S1",
      url: "https://en.wikipedia.org/wiki/Acme",
      title: "Acme Robotics",
      retrievedAt: "2026-06-01T09:00:00Z",
      sha256: sha256Text(TEXT),
    },
  ],
  claims: [
    {
      id: "C1",
      text: "Acme Robotics employs 1200 people.",
      citations: [{ source: "S1", quote: "employs 1,200 people" }],
    },
  ],
  ...over,
});

const codes = (r: ReturnType<typeof verifyDossier>): DossierProblemCode[] =>
  r.problems.map((p) => p.code);

describe("verifyDossier", () => {
  it("accepts a dossier whose quotes are in the saved sources", () => {
    const r = verifyDossier(dossier(), { S1: TEXT });
    expect(r).toMatchObject({ ok: true, problems: [], claims: 1, citations: 1 });
  });

  it("ignores line wrapping and typographic quotes when matching", () => {
    const wrapped = TEXT.replace("was founded", "was\n   founded").replace("Acme", "“Acme”");
    const d = dossier({
      sources: [{ ...dossier().sources[0], sha256: sha256Text(wrapped) }],
      claims: [
        {
          id: "C1",
          text: "Acme Robotics was founded in 2011.",
          citations: [{ source: "S1", quote: '"Acme" Robotics was founded in 2011' }],
        },
      ],
    });
    expect(verifyDossier(d, { S1: wrapped }).ok).toBe(true);
  });

  it("refuses a claim with no citation, and a quote too short to prove anything", () => {
    const none = dossier({ claims: [{ id: "C1", text: "Acme is big.", citations: [] }] });
    expect(codes(verifyDossier(none, { S1: TEXT }))).toEqual(["schema"]);
    const short = dossier({
      claims: [{ id: "C1", text: "Acme is big.", citations: [{ source: "S1", quote: "Acme" }] }],
    });
    expect(codes(verifyDossier(short, { S1: TEXT }))).toEqual(["schema"]);
    expect(verifyDossier("not a dossier", {}).ok).toBe(false);
    expect(verifyDossier(dossier({ extra: 1 }), { S1: TEXT }).ok).toBe(false);
  });

  it("finds a quote that is not in the source, and a source that is not listed", () => {
    const wrong = dossier({
      claims: [
        {
          id: "C1",
          text: "Acme makes toasters.",
          citations: [{ source: "S1", quote: "Acme makes the best toasters" }],
        },
        {
          id: "C2",
          text: "Acme employs people.",
          citations: [{ source: "S9", quote: "employs 1,200 people" }],
        },
      ],
    });
    const r = verifyDossier(wrong, { S1: TEXT });
    expect(codes(r)).toEqual(["quote-not-found", "unknown-source"]);
    expect(r.problems.map((p) => p.claim)).toEqual(["C1", "C2"]);
  });

  it("finds a figure in a claim that no quote supports", () => {
    const d = dossier({
      claims: [
        {
          id: "C1",
          text: "Revenue was 84 million dollars in fiscal 2024.",
          citations: [{ source: "S1", quote: "revenue of 48 million dollars in fiscal 2024" }],
        },
      ],
    });
    const r = verifyDossier(d, { S1: TEXT });
    expect(codes(r)).toEqual(["number-unsupported"]);
    expect(r.problems[0]?.message).toContain("84");
  });

  it("notices a snapshot that changed after it was saved, and one that is missing", () => {
    expect(codes(verifyDossier(dossier(), { S1: `${TEXT}\nAn extra line.` }))).toContain(
      "snapshot-changed",
    );
    expect(codes(verifyDossier(dossier(), {}))).toEqual(["missing-snapshot"]);
  });

  it("refuses sources from hosts that are not allowed, when told which are", () => {
    const opts = { allowedHosts: ["*.wikipedia.org", "arxiv.org"] };
    expect(verifyDossier(dossier(), { S1: TEXT }, opts).ok).toBe(true);
    const bad = dossier({
      sources: [{ ...dossier().sources[0], url: "https://evil.example.net/acme" }],
    });
    expect(codes(verifyDossier(bad, { S1: TEXT }, opts))).toEqual(["host-not-allowed"]);
  });

  it("refuses repeated ids", () => {
    const c = dossier().claims[0];
    expect(codes(verifyDossier(dossier({ claims: [c, c] }), { S1: TEXT }))).toEqual([
      "duplicate-id",
    ]);
  });

  it("any passage of the source passes as a quote, and invented text never does", () => {
    const plain = normaliseText(TEXT);
    fc.assert(
      fc.property(fc.nat(plain.length), fc.integer({ min: 12, max: 60 }), (start, len) => {
        const quote = plain.slice(start, start + len).trim();
        fc.pre(quote.length >= 12 && !/\d/.test(quote));
        const d = dossier({
          claims: [{ id: "C1", text: "A statement.", citations: [{ source: "S1", quote }] }],
        });
        return verifyDossier(d, { S1: TEXT }).ok;
      }),
      { numRuns: 100 },
    );
    fc.assert(
      fc.property(fc.string({ minLength: 14, maxLength: 40 }), (invented) => {
        fc.pre(!plain.includes(normaliseText(invented)) && normaliseText(invented).length >= 12);
        const d = dossier({
          claims: [
            { id: "C1", text: "A statement.", citations: [{ source: "S1", quote: invented }] },
          ],
        });
        return !verifyDossier(d, { S1: TEXT }).ok;
      }),
      { numRuns: 100 },
    );
  });
});
