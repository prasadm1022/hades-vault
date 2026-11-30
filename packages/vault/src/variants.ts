/**
 * The ways a known secret value can show up in text, for exact-match redaction:
 * raw, base64 and base64url (all three byte alignments, so a value embedded inside a longer
 * base64 blob is found too), URL-encoded (several spellings), hex (both cases) and
 * JSON-escaped. Whitespace and zero-width characters are removed from every variant because the
 * matcher runs over a "squeezed" view of the text; that is what catches secrets that were split
 * across spaces or lines.
 */

/** Whitespace and invisible characters that the matcher ignores. */
export function isIgnorable(c: number): boolean {
  return (
    (c >= 9 && c <= 13) ||
    c === 32 ||
    c === 0xa0 ||
    c === 0xad || // soft hyphen
    c === 0x34f ||
    c === 0x61c ||
    c === 0x1680 ||
    c === 0x180e ||
    (c >= 0x2000 && c <= 0x200f) || // spaces, zero-width characters, direction marks
    (c >= 0x2028 && c <= 0x202f) || // line/paragraph separators, bidi controls, narrow nbsp
    (c >= 0x205f && c <= 0x206f) || // medium space, word joiner, invisible operators
    c === 0x3000 ||
    c === 0xfeff
  );
}

export function squeeze(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) if (!isIgnorable(s.charCodeAt(i))) out += s[i];
  return out;
}

/** Shortest variant worth matching; shorter strings would redact ordinary text. */
export const MIN_VARIANT_LENGTH = 8;

export function secretVariants(value: string): string[] {
  const out = new Set<string>();
  const add = (s: string): void => {
    const q = squeeze(s);
    if (q.length >= MIN_VARIANT_LENGTH) out.add(q);
  };
  const bytes = Buffer.from(value, "utf8");

  add(value);

  // base64 / base64url. For a value that starts k bytes into a 3-byte group, the leading chars
  // that mix in the unknown preceding bytes are dropped, and so is the trailing char of a
  // partial final group (it mixes in the unknown following byte). What remains is the same text
  // wherever the value sits inside a larger encoded blob.
  const lead = [0, 2, 3] as const;
  for (const k of [0, 1, 2] as const) {
    const buf = Buffer.concat([Buffer.alloc(k), bytes]);
    for (const enc of [buf.toString("base64"), buf.toString("base64url")]) {
      if (k === 0) {
        add(enc); // The standalone, padded form.
      }
      let s = enc.replace(/=+$/, "").slice(lead[k]);
      if (buf.length % 3 !== 0) s = s.slice(0, -1);
      add(s);
    }
  }

  // URL encoding: the usual encodeURIComponent, lowercase hex digits, RFC 3986 strict (also
  // escapes !'()*), form style (+ for space), twice-encoded, and every byte percent-encoded.
  let uri = value;
  try {
    uri = encodeURIComponent(value); // Throws on a lone surrogate; the byte forms below still apply.
  } catch {
    // keep `uri === value`
  }
  // Variants equal to the raw value are harmless: the set de-duplicates them.
  add(uri);
  add(uri.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  add(uri.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`));
  add(uri.replace(/%20/g, "+"));
  try {
    add(encodeURIComponent(uri)); // Encoded twice, as a redirect URL inside a query string.
  } catch {
    // unreachable for a string that encoded once; kept so tracking can never throw
  }
  const everyByte = [...bytes]
    .map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`)
    .join("");
  add(everyByte);
  add(everyByte.toLowerCase());

  // Hex of the UTF-8 bytes.
  const hex = bytes.toString("hex");
  add(hex);
  add(hex.toUpperCase());

  // How it appears inside a JSON string: quotes, backslashes and control characters escaped
  // (JSON.stringify), `/` escaped as some encoders do, and non-ASCII as \uXXXX (Python's default).
  const json = JSON.stringify(value).slice(1, -1);
  if (json !== value) add(json);
  add(json.replace(/\//g, "\\/"));
  // eslint-disable-next-line no-control-regex -- the escape is for non-ASCII only
  const ascii = json.replace(/[^\u0000-\u007f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
  if (ascii !== json) add(ascii);

  return [...out];
}
