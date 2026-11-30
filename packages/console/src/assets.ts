/**
 * The console's only two static files, as strings so a bundler has nothing to copy. The page
 * works without the script; it only stops double submits and keeps expiry hints fresh. Neither
 * file loads anything from another origin.
 */

export const CONSOLE_CSS = `
:root {
  color-scheme: light dark;
  --bg: #fbfbfa; --fg: #1d1d1b; --muted: #5c5c57; --line: #cfcfc8; --card: #ffffff;
  --accent: #0b5cad; --ok: #1a6b36; --bad: #a3231f; --warn: #8a5a00;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #161615; --fg: #ecece8; --muted: #a8a8a0; --line: #3a3a36; --card: #1f1f1d;
    --accent: #7ab4f5; --ok: #6fd08c; --bad: #ff8a84; --warn: #f0c060;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
header, main, footer { max-width: 62rem; margin: 0 auto; padding: 0.75rem 1rem; }
header { display: flex; flex-wrap: wrap; gap: 0.5rem 1.5rem; align-items: baseline; border-bottom: 1px solid var(--line); }
.brand { margin: 0; font-weight: 700; }
nav { display: flex; flex-wrap: wrap; gap: 0.25rem 1rem; }
a { color: var(--accent); }
a[aria-current="page"] { color: var(--fg); font-weight: 700; text-decoration: none; }
a:focus-visible, button:focus-visible, input:focus-visible, select:focus-visible, main:focus-visible {
  outline: 3px solid var(--accent); outline-offset: 2px;
}
main:focus { outline: none; }
.skip { position: absolute; left: -999px; top: 0; background: var(--card); padding: 0.5rem 1rem; }
.skip:focus { left: 0.5rem; top: 0.5rem; z-index: 10; }
h1 { font-size: 1.5rem; margin: 0.5rem 0 1rem; }
h2 { font-size: 1.15rem; margin: 1.5rem 0 0.5rem; }
table { border-collapse: collapse; width: 100%; background: var(--card); }
caption { text-align: left; color: var(--muted); padding: 0.25rem 0; }
th, td { border: 1px solid var(--line); padding: 0.4rem 0.6rem; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
thead th { background: var(--bg); }
tbody th { font-weight: 600; width: 12rem; }
.banner { max-width: 62rem; margin: 0.5rem auto; padding: 0.6rem 1rem; border: 2px solid var(--bad); color: var(--bad); font-weight: 600; }
.status { font-weight: 700; }
.status-approved, .status-consumed { color: var(--ok); }
.status-denied, .status-expired { color: var(--bad); }
.status-pending { color: var(--warn); }
.note { border-left: 4px solid var(--accent); padding: 0.25rem 0.75rem; background: var(--card); }
.error { border-left: 4px solid var(--bad); padding: 0.25rem 0.75rem; background: var(--card); }
form { margin: 1rem 0; }
fieldset { border: 1px solid var(--line); padding: 0.75rem 1rem; margin: 0 0 1rem; background: var(--card); }
label { display: block; margin: 0.5rem 0 0.2rem; font-weight: 600; }
label.inline { display: flex; gap: 0.5rem; align-items: center; font-weight: 400; }
input[type="text"], input[type="password"], select { width: 100%; max-width: 28rem; font: inherit; padding: 0.4rem; color: var(--fg); background: var(--bg); border: 1px solid var(--muted); }
button { font: inherit; padding: 0.5rem 1.1rem; margin-right: 0.5rem; cursor: pointer; border: 2px solid var(--fg); background: var(--card); color: var(--fg); }
button.danger { border-color: var(--bad); color: var(--bad); }
footer { color: var(--muted); font-size: 0.9rem; border-top: 1px solid var(--line); margin-top: 2rem; }
@media (prefers-reduced-motion: no-preference) { a, button { transition: none; } }
`;

export const CONSOLE_JS = `"use strict";
// Progressive enhancement only: every page works without this file.
(function () {
  // A double click must not send a decision twice.
  var forms = document.querySelectorAll("form");
  Array.prototype.forEach.call(forms, function (form) {
    form.addEventListener("submit", function (ev) {
      if (form.getAttribute("data-sent") === "1") { ev.preventDefault(); return; }
      form.setAttribute("data-sent", "1");
      window.setTimeout(function () { form.removeAttribute("data-sent"); }, 4000);
    });
  });
  // Keep "expires in ..." hints current while the page stays open.
  function relative(ms) {
    var m = Math.floor(Math.abs(ms) / 60000);
    var t = m < 1 ? "less than a minute" : m < 60 ? m + " min" : m < 2880 ? Math.floor(m / 60) + " h " + (m % 60) + " min" : Math.floor(m / 1440) + " days";
    return ms >= 0 ? "in " + t : t + " ago";
  }
  function refresh() {
    var els = document.querySelectorAll("time[data-relative]");
    Array.prototype.forEach.call(els, function (el) {
      var at = Date.parse(el.getAttribute("datetime") || "");
      if (!isNaN(at)) el.textContent = relative(at - Date.now());
    });
  }
  refresh();
  window.setInterval(refresh, 30000);
  var first = document.querySelector("[data-autofocus]");
  if (first && typeof first.focus === "function") first.focus();
})();
`;
