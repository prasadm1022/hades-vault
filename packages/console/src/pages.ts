/**
 * Page bodies. Card text is shown as the vault restated it: escaped, and with control and bidi
 * characters turned into spaces, nothing else changed. Forms post back to this origin with the
 * session's CSRF token; the passphrase field is never filled in by the server.
 */
import type { ApprovalCard, BudgetView, ConsoleDigest } from "./types";
import { Raw, html, plain } from "./html";

const KIND_LABEL: Record<string, string> = {
  charter: "Charter",
  "reserved-action": "Reserved action",
  signoff: "Sign-off",
  "skill-promotion": "Skill promotion",
  budget: "Budget",
  "new-department": "New department",
  "veto-override": "Veto override",
  credential: "Credential",
  other: "Other",
};

export const kindLabel = (k: string): string => KIND_LABEL[k] ?? "Other";

/** "in 2 h 5 min" or "3 min ago", from the server's clock. */
export function relative(iso: string, now: Date): string {
  const ms = Date.parse(iso) - now.getTime();
  if (!Number.isFinite(ms)) return "unknown";
  const mins = Math.floor(Math.abs(ms) / 60_000);
  const text =
    mins < 1
      ? "less than a minute"
      : mins < 60
        ? `${mins} min`
        : mins < 2880
          ? `${Math.floor(mins / 60)} h ${mins % 60} min`
          : `${Math.floor(mins / 1440)} days`;
  return ms >= 0 ? `in ${text}` : `${text} ago`;
}

const when = (iso: string, now: Date): Raw =>
  html`<time datetime="${iso}" data-relative>${relative(iso, now)}</time> (${iso})`;

const needs = (c: ApprovalCard): string =>
  [c.requires.stepUp ? "presence check" : "", c.requires.secondApprover ? "second approver" : ""]
    .filter(Boolean)
    .join(", ") || "presence check";

const cardHref = (id: string): string => `/cards/${encodeURIComponent(id)}`;

export function inboxBody(
  cards: readonly ApprovalCard[],
  now: Date,
  show: "pending" | "decided",
  digest?: ConsoleDigest,
): Raw {
  if (cards.length === 0) {
    return html`${digest ? html`<p class="note">${digest.text}</p>` : ""}
      <p>
        ${
          show === "pending"
            ? "No cards are waiting. Nothing is blocked on you."
            : "No decided cards yet."
        }
      </p>`;
  }
  const rows = cards.map(
    (c) =>
      html`<tr>
        <th scope="row"><a href="${cardHref(c.id)}">${c.title}</a></th>
        <td>${kindLabel(c.kind)}</td>
        <td>${c.actionClass ?? "none"}</td>
        <td>${c.requestedBy}</td>
        <td>
          ${
            show === "pending"
              ? when(c.expiresAt, now)
              : html`<span class="status status-${c.status}">${c.status}</span>${
                    c.decidedBy ? html` by ${c.decidedBy}` : ""
                  }`
          }
        </td>
        <td>${needs(c)}</td>
      </tr>`,
  );
  return html`${digest ? html`<p class="note">${digest.text}</p>` : ""}
    <table>
      <caption>
        ${
          show === "pending"
            ? "Cards waiting for you, soonest expiry first. A card that expires is denied."
            : "Recently decided cards"
        }
      </caption>
      <thead>
        <tr>
          <th scope="col">Card</th>
          <th scope="col">Kind</th>
          <th scope="col">Class</th>
          <th scope="col">Requested by</th>
          <th scope="col">${show === "pending" ? "Expires" : "Outcome"}</th>
          <th scope="col">Needs</th>
        </tr>
      </thead>
      <tbody>
        ${rows}
      </tbody>
    </table>`;
}

/** Method and proof inputs shared by approving and resetting. Never pre-filled. */
function presenceFields(approvers: readonly string[]): Raw {
  return html`<fieldset>
    <legend>Presence check</legend>
    <label for="method">Method</label>
    <select id="method" name="method">
      <option value="passphrase">Vault passphrase</option>
      <option value="totp">One-time code (TOTP)</option>
    </select>
    <label for="secret">Passphrase or code</label>
    <input
      id="secret"
      name="secret"
      type="password"
      autocomplete="off"
      spellcheck="false"
      maxlength="1024"
      data-autofocus
    />
    <label for="by">Approving as</label>
    <select id="by" name="by">
      ${approvers.map((a) => html`<option value="${a}">${a}</option>`)}
    </select>
  </fieldset>`;
}

export function cardBody(
  card: ApprovalCard,
  o: { csrf: string; approvers: readonly string[]; now: Date },
): Raw {
  const facts = Object.entries(card.facts);
  const detail: [string, Raw | string][] = [
    ["Card", card.id],
    ["Kind", kindLabel(card.kind)],
    ["Action class", card.actionClass ?? "none"],
    ["Tool", card.tool ?? "none"],
    ["Arguments hash", card.argsHash ?? "none"],
    ["Requested by", card.requestedBy],
    ["Ticket", card.ticketId ?? "none"],
    ["Created", when(card.createdAt, o.now)],
    ["Expires", when(card.expiresAt, o.now)],
    ["Needs", needs(card)],
  ];
  const decided =
    card.status === "pending"
      ? html`<form method="post" action="${cardHref(card.id)}/decide" autocomplete="off">
          <input type="hidden" name="csrf" value="${o.csrf}" />
          ${presenceFields(o.approvers)}
          <button type="submit" name="decision" value="approve">Approve</button>
          <button type="submit" name="decision" value="deny" class="danger" formnovalidate>
            Deny
          </button>
          <p>
            Approving asks the vault to check that you are here. Denying needs no proof. The card is
            denied if it expires.
          </p>
        </form>`
      : html`<p>
          This card is <span class="status status-${card.status}">${card.status}</span>${
            card.decidedBy
              ? html` (decided by
                ${card.decidedBy}${card.decidedAt ? html` at ${card.decidedAt}` : ""})`
              : ""
          }.
        </p>`;
  return html`<p>Status: <span class="status status-${card.status}">${card.status}</span></p>
    <p>${card.summary}</p>
    <h2>Facts, as the vault restated them</h2>
    ${
      facts.length === 0
        ? html`<p>This card carries no facts.</p>`
        : html`<table>
            <caption>
              Facts
            </caption>
            <tbody>
              ${facts.map(
                ([k, v]) =>
                  html`<tr>
                    <th scope="row">${k}</th>
                    <td>${v}</td>
                  </tr>`,
              )}
            </tbody>
          </table>`
    }
    <h2>Details</h2>
    <table>
      <caption>
        Card details
      </caption>
      <tbody>
        ${detail.map(
          ([k, v]) =>
            html`<tr>
              <th scope="row">${k}</th>
              <td>${v}</td>
            </tr>`,
        )}
      </tbody>
    </table>
    <h2>Decision</h2>
    ${decided}`;
}

export function budgetBody(view: BudgetView | undefined): Raw {
  if (!view) {
    return html`<p class="note">
      Budget data is not connected to this console. Run <code>hades budget</code> in a terminal.
    </p>`;
  }
  if (view.rows.length === 0) {
    return html`<p>
      No budget envelopes for ${view.period}. Set one with
      <code>hades budget set &lt;department&gt; &lt;dollars&gt;</code>.
    </p>`;
  }
  return html`<table>
    <caption>
      Monthly envelopes, ${view.period} (USD)
    </caption>
    <thead>
      <tr>
        <th scope="col">Department</th>
        <th scope="col">Allocated</th>
        <th scope="col">Spent</th>
        <th scope="col">Remaining</th>
      </tr>
    </thead>
    <tbody>
      ${view.rows.map(
        (r) =>
          html`<tr>
            <th scope="row">${r.scope}</th>
            <td>${r.allocated}</td>
            <td>${r.spent}</td>
            <td>${r.remaining}</td>
          </tr>`,
      )}
    </tbody>
  </table>`;
}

export function killBody(
  state: { epoch: number; killed: boolean; reason?: string; at?: string },
  o: { csrf: string; approvers: readonly string[] },
): Raw {
  const status = state.killed
    ? html`<p class="error" role="status">
        The kill switch is <strong>engaged</strong>${state.at ? html` since ${state.at}` : ""}:
        ${state.reason ?? "no reason recorded"}. Every token is revoked and no new one is issued.
      </p>`
    : html`<p class="note" role="status">
        The kill switch is not engaged (epoch ${state.epoch}).
      </p>`;
  return html`${status}
    <h2>Engage</h2>
    <form method="post" action="/kill">
      <input type="hidden" name="csrf" value="${o.csrf}" />
      <label for="reason">Reason</label>
      <input id="reason" name="reason" type="text" maxlength="500" required />
      <label class="inline"
        ><input type="checkbox" name="confirm" value="yes" required /> I understand this revokes
        every token and stops every run.</label
      >
      <button type="submit" class="danger">Engage kill switch</button>
    </form>
    ${
      state.killed
        ? html`<h2>Reset</h2>
            <form method="post" action="/kill/reset" autocomplete="off">
              <input type="hidden" name="csrf" value="${o.csrf}" />
              ${presenceFields(o.approvers)}
              <button type="submit">Reset kill switch</button>
            </form>`
        : ""
    }`;
}

/** A plain message page: the outcome of an action, or a refusal. */
export function messageBody(
  kind: "ok" | "error",
  message: string,
  links: { href: string; label: string }[] = [{ href: "/", label: "Back to the inbox" }],
): Raw {
  return html`<p class="${kind === "ok" ? "note" : "error"}" role="status">${plain(message)}</p>
    <p>${links.map((l) => html`<a href="${l.href}">${l.label}</a> `)}</p>`;
}
