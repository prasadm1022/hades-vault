/**
 * Helpers for putting stored text onto cards. Goal and agent text is untrusted: it is flattened to
 * one line, stripped of control and bidi characters, truncated and quoted, so it can never pose as
 * a fact line, a heading or another field of the card.
 */
/* eslint-disable no-control-regex -- stripping control characters is the point */
const CONTROL = new RegExp(
  "[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff]",
  "g",
);
/* eslint-enable no-control-regex */

export function oneLine(text: string, max = 120): string {
  const flat = text.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Quoted, so the console renders it as data. */
export const quoted = (text: string, max = 120): string => JSON.stringify(oneLine(text, max));

export const slug = (text: string, max = 40): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "") || "general";
