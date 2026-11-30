/**
 * HTML building with escaping on by default. Every interpolation is escaped unless it was built by
 * this module (`Raw`), so card text, which is data, can never become markup. Pages use no inline
 * script, no inline style and no event-handler attributes, which the content security policy
 * would block anyway.
 */

export class Raw {
  constructor(readonly html: string) {}
  toString(): string {
    return this.html;
  }
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
};

export const esc = (s: unknown): string => String(s).replace(/[&<>"'`]/g, (c) => ESCAPES[c] ?? c);

/* eslint-disable no-control-regex -- stripping control and bidi characters is the point */
const NON_PRINTING = new RegExp(
  "[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069]",
  "g",
);
/* eslint-enable no-control-regex */

/**
 * Text from a card, as shown: control, zero-width and bidirectional-override characters become a
 * space, so a value cannot hide text or reorder a row. The vault already does this when it restates
 * a card; doing it again here costs nothing and does not depend on the vault having done it.
 */
export const plain = (s: unknown): string => String(s).replace(NON_PRINTING, " ");

/** Tagged template: values are escaped, arrays are joined, `Raw` passes through, nothing renders as empty. */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Raw {
  const part = (v: unknown): string => {
    if (v instanceof Raw) return v.html;
    if (Array.isArray(v)) return v.map(part).join("");
    if (v === null || v === undefined || v === false) return "";
    return esc(plain(v));
  };
  let out = strings[0] ?? "";
  values.forEach((v, i) => {
    out += part(v) + (strings[i + 1] ?? "");
  });
  return new Raw(out);
}

export interface Page {
  title: string;
  /** Which nav entry is current. */
  nav?: "inbox" | "decided" | "budget" | "kill";
  /** Shown above the content, for example the kill switch banner. */
  banner?: Raw;
  body: Raw;
}

const NAV: { id: NonNullable<Page["nav"]>; href: string; label: string }[] = [
  { id: "inbox", href: "/", label: "Inbox" },
  { id: "decided", href: "/?show=decided", label: "Decided" },
  { id: "budget", href: "/budget", label: "Budget" },
  { id: "kill", href: "/kill", label: "Kill switch" },
];

/** The page shell: skip link, landmarks, one stylesheet and one deferred script, both same-origin. */
export function layout(p: Page): string {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="referrer" content="no-referrer" />
        <title>${p.title} - Hades console</title>
        <link rel="stylesheet" href="/static/console.css" />
        <script src="/static/console.js" defer></script>
      </head>
      <body>
        <a class="skip" href="#main">Skip to content</a>
        <header>
          <p class="brand">Hades console</p>
          <nav aria-label="Console">
            ${NAV.map(
              (n) =>
                html`<a href="${n.href}" ${n.id === p.nav ? new Raw(' aria-current="page"') : ""}
                  >${n.label}</a
                >`,
            )}
          </nav>
        </header>
        ${p.banner ?? ""}
        <main id="main" tabindex="-1">
          <h1>${p.title}</h1>
          ${p.body}
        </main>
        <footer>
          <p>Local console. The vault checks that you are present on every approval.</p>
        </footer>
      </body>
    </html> `.html;
}
