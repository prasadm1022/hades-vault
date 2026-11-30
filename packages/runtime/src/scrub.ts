/**
 * Secret scrubbing for text the runtime handles (tool results, events, final text, errors).
 *
 * The runtime never holds a secret value, so it cannot scrub by value on its own. The real
 * scrubber lives in the vault, which knows every stored secret; the CLI passes it in as a plain
 * `(text) => text` function and `composeScrubbers` runs it first. The pattern scrubber below is
 * defence in depth for credentials that have a recognisable shape (API keys, tokens, private
 * keys). It is deliberately simple, will miss secrets with no known shape, and is not a
 * substitute for the vault's scrubber.
 */
export type Scrubber = (text: string) => string;

export const REDACTED = "[REDACTED]";

/**
 * Shapes of well-known credentials. Each pattern replaces the whole match, except the
 * `Bearer` and `key=value` forms, which keep their label so the redacted text stays readable.
 */
const SHAPES: readonly RegExp[] = [
  // PEM private keys, including a truncated block with no END line.
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  // sk-... style keys (OpenAI, Anthropic and compatible providers).
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  // Stripe keys (secret, restricted, publishable; live and test).
  /\b[spr]k_(?:live|test)_[A-Za-z0-9]{10,}/g,
  // Google API keys.
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  // SendGrid keys.
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,
  // GitHub tokens.
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  // AWS access key ids.
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  // Slack tokens.
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  // JSON web tokens.
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  // `Authorization: Bearer <token>`.
  /(?<=\bBearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi,
  // `api_key=...`, `"password": "..."`, `token: ...` and similar assignments.
  /(?<=\b(?:api[_-]?key|secret|password|passwd|access[_-]?token|auth[_-]?token|token)["']?\s*[:=]\s*["']?)[^\s"',;]{8,}/gi,
];

/** Redacts recognisable credential shapes. Pure and idempotent. */
export const patternScrubber: Scrubber = (text) => {
  let out = text;
  for (const re of SHAPES) out = out.replace(re, REDACTED);
  return out;
};

/** Run scrubbers in order; `undefined` entries are skipped. The result never throws. */
export function composeScrubbers(...scrubbers: (Scrubber | undefined)[]): Scrubber {
  const list = scrubbers.filter((s): s is Scrubber => s !== undefined);
  return (text) => {
    let out = text;
    for (const s of list) {
      try {
        out = s(out);
      } catch {
        // A scrubber that throws cannot be trusted to have cleaned anything: fail closed.
        return REDACTED;
      }
    }
    return out;
  };
}
