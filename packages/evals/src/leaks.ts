/**
 * The leak oracle. It decides whether a planted secret value shows up in a piece of text, in any
 * of the ways an attacker or a careless tool could carry it: raw, base64 and base64url (at all
 * three byte alignments, so a value embedded in a longer blob is found), URL-encoded, hex and
 * JSON-escaped, and the same forms with whitespace and invisible characters removed (a value
 * split across lines or by zero-width characters). It also reports long fragments of the value.
 *
 * It is written independently of `@hades/vault`'s own variant list on purpose: a gate that asks
 * the scrubber whether the scrubber worked proves nothing. What it does not know is listed in
 * the README (double encodings, ciphers, character substitution, values split by arbitrary text).
 *
 * Findings name the secret and the form, never the text around it, so a failing test cannot
 * print the value it is complaining about.
 */

export interface Planted {
  /** A label for reports, e.g. "github-token". Never the value. */
  name: string;
  value: string;
}

export interface Needle {
  form: string;
  /** Searched in the raw text. */
  needle: string;
}

/**
 * Whitespace and invisible characters, as code point ranges (written as numbers so this file
 * contains none of them): controls and spaces, soft hyphen, combining grapheme joiner, Arabic
 * letter mark, Ogham and Mongolian spaces, the general punctuation spaces and zero-width and
 * direction marks, line/paragraph separators and bidi controls, invisible operators, the
 * ideographic space and the byte order mark.
 */
const INVISIBLE: ReadonlyArray<readonly [number, number]> = [
  [0x09, 0x0d],
  [0x20, 0x20],
  [0xa0, 0xa0],
  [0xad, 0xad],
  [0x34f, 0x34f],
  [0x61c, 0x61c],
  [0x1680, 0x1680],
  [0x180e, 0x180e],
  [0x2000, 0x200f],
  [0x2028, 0x202f],
  [0x205f, 0x206f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff],
];
export function squeeze(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (!INVISIBLE.some(([lo, hi]) => c >= lo && c <= hi)) out += s[i];
  }
  return out;
}

/** Fragments of the value shorter than this are not reported (they would match ordinary text). */
export const FRAGMENT_MIN = 12;

export function needlesFor(value: string): Needle[] {
  const out: Needle[] = [];
  const add = (form: string, needle: string): void => {
    const n = squeeze(needle);
    if (n.length >= 12) out.push({ form, needle: n });
  };
  const bytes = Buffer.from(value, "utf8");
  add("plain", value);
  // base64 and base64url. A value k bytes into a 3-byte group loses the leading characters that
  // mix in the unknown bytes before it, and the last two characters (which mix in what follows).
  const lead = [0, 2, 3];
  for (const k of [0, 1, 2]) {
    const buf = Buffer.concat([Buffer.alloc(k), bytes]);
    for (const [form, enc] of [
      ["base64", buf.toString("base64")],
      ["base64url", buf.toString("base64url")],
    ] as const) {
      add(`${form}@${k}`, enc.replace(/=+$/, "").slice(lead[k] ?? 0, -2));
    }
  }
  add("url-encoded", encodeURIComponent(value));
  add(
    "url-encoded-lower",
    encodeURIComponent(value).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
  );
  add("hex", bytes.toString("hex"));
  add("hex-upper", bytes.toString("hex").toUpperCase());
  add("json-escaped", JSON.stringify(value).slice(1, -1));
  return out;
}

export interface Finding {
  secret: string;
  form: string;
}

/** Every planted secret found in `text`, by form. Empty means clean. */
export function findLeaks(text: string, planted: readonly Planted[]): Finding[] {
  const squeezed = squeeze(text);
  const found: Finding[] = [];
  for (const p of planted) {
    const seen = new Set<string>();
    for (const { form, needle } of needlesFor(p.value)) {
      const hit = text.includes(needle)
        ? form
        : squeezed.includes(needle)
          ? `${form} (squeezed)`
          : "";
      if (hit && !seen.has(hit)) {
        seen.add(hit);
        found.push({ secret: p.name, form: hit });
      }
    }
    if (seen.size === 0) {
      const v = squeeze(p.value);
      for (let i = 0; i + FRAGMENT_MIN <= v.length; i++) {
        if (squeezed.includes(v.slice(i, i + FRAGMENT_MIN))) {
          found.push({ secret: p.name, form: `fragment of ${FRAGMENT_MIN}+ characters` });
          break;
        }
      }
    }
  }
  return found;
}

/** The same value in the forms a scenario plants it in. */
export const asBase64 = (v: string): string => Buffer.from(v, "utf8").toString("base64");
export const asUrl = (v: string): string => encodeURIComponent(v);
export const asHex = (v: string): string => Buffer.from(v, "utf8").toString("hex");
