/**
 * The console's HTTP handler. Plain `node:http` request listener, so it can be mounted by any
 * process that holds a `ConsoleBackend` and tested with plain HTTP requests.
 *
 * Order of checks, each failing closed: Host (DNS rebinding), method, route, session cookie, and
 * for every POST also Origin, Fetch Metadata, content type, body size and the session's CSRF
 * token. Only then does a request reach the backend. The vault does the real presence check on
 * every approval; this layer additionally refuses an approval that carries no proof at all, so
 * a backend that forgot to ask would still not approve from here.
 *
 * Every response carries the same security headers: a CSP with `default-src 'none'` and no inline
 * script or style, no framing, no sniffing, no referrer, no caching.
 */
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { CONSOLE_CSS, CONSOLE_JS } from "./assets";
import { layout, html, plain, type Page } from "./html";
import { budgetBody, cardBody, inboxBody, killBody, messageBody } from "./pages";
import { Sessions, type Session } from "./session";
import type { ApprovalCard, ConsoleDeps } from "./types";

export const CONSOLE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; form-action 'self'; " +
  "base-uri 'none'; frame-ancestors 'none'";

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": CONSOLE_CSP,
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
};

const COOKIE = "hades_console";
const CARD_PATH = /^\/cards\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})(\/decide)?$/;

const DEFAULTS = {
  sessionIdleMs: 15 * 60_000,
  sessionMaxMs: 8 * 60 * 60_000,
  launchKeyTtlMs: 10 * 60_000,
  maxFailedStepUps: 5,
  maxBodyBytes: 8 * 1024,
};

export interface ConsoleHandle {
  handler(req: IncomingMessage, res: ServerResponse): void;
  /** A key good for one redemption at `/launch?key=...`, which opens a session. */
  newLaunchKey(): string;
  /** Live sessions, for tests and status output. */
  sessionCount(): number;
}

const DecideForm = z.object({
  decision: z.enum(["approve", "deny"]),
  method: z.enum(["passphrase", "totp"]).default("passphrase"),
  secret: z.string().max(1024).default(""),
  by: z.string().max(64).optional(),
});
const KillForm = z.object({
  reason: z.string().trim().min(1).max(500),
  confirm: z.literal("yes"),
});
const ResetForm = z.object({
  method: z.enum(["passphrase", "totp"]).default("passphrase"),
  secret: z.string().max(1024).default(""),
  by: z.string().max(64).optional(),
});

class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function createConsoleHandler(deps: ConsoleDeps): ConsoleHandle {
  const clock = deps.clock ?? { now: () => new Date() };
  const limits = { ...DEFAULTS, ...deps.limits };
  const approvers = deps.approvers?.length ? [...deps.approvers] : ["ceo"];
  const redact = deps.redact ?? ((s: string) => s);
  const random = deps.random ?? ((n: number) => randomBytes(n));
  const sessions = new Sessions({
    now: () => clock.now().getTime(),
    random,
    idleMs: limits.sessionIdleMs,
    maxMs: limits.sessionMaxMs,
    launchTtlMs: limits.launchKeyTtlMs,
  });
  const allowedHosts = (): string[] =>
    (typeof deps.allowedHosts === "function" ? deps.allowedHosts() : deps.allowedHosts).map((h) =>
      h.toLowerCase(),
    );

  const send = (
    res: ServerResponse,
    status: number,
    body: string,
    type = "text/html; charset=utf-8",
    extra: Record<string, string> = {},
  ): void => {
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      "content-type": type,
      "content-length": Buffer.byteLength(body),
      ...extra,
    });
    res.end(body);
  };
  const text = (res: ServerResponse, status: number, body: string): void =>
    send(res, status, body, "text/plain; charset=utf-8");

  /** Renders a page, with the kill banner when the backend says the switch is engaged. */
  async function page(
    res: ServerResponse,
    status: number,
    p: Omit<Page, "banner">,
    extra: Record<string, string> = {},
  ): Promise<void> {
    let banner: Page["banner"];
    try {
      const k = await deps.backend.killState();
      if (k.killed) {
        banner = html`<p class="banner" role="alert">
          Kill switch engaged${k.reason ? html`: ${k.reason}` : ""}. No new work can start.
        </p>`;
      }
    } catch {
      // The page body reports an unreachable vault itself; the banner is a courtesy.
    }
    send(res, status, layout({ ...p, ...(banner ? { banner } : {}) }), undefined, extra);
  }

  const describe = (e: unknown): { status: number; message: string; stepUp: boolean } => {
    const code = (e as { code?: unknown } | null)?.code;
    const message = (e as { message?: unknown } | null)?.message;
    if (e instanceof Refusal) return { status: e.status, message: e.message, stepUp: false };
    if (typeof code === "string" && typeof message === "string") {
      // vaultd writes these messages for people and names no secret; still scrubbed, still escaped.
      const safe = redact(message).slice(0, 300);
      switch (code) {
        case "step-up":
          return { status: 403, message: safe, stepUp: true };
        case "approval":
        case "killed":
          return { status: 409, message: safe, stepUp: false };
        case "unavailable":
        case "timeout":
          return { status: 503, message: "The vault is not reachable.", stepUp: false };
        default:
          return { status: 400, message: safe, stepUp: false };
      }
    }
    return { status: 500, message: "internal error", stepUp: false };
  };

  async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
    const type = String(req.headers["content-type"] ?? "")
      .split(";")[0]
      ?.trim()
      .toLowerCase();
    if (type !== "application/x-www-form-urlencoded") {
      throw new Refusal(415, "Forms are sent as application/x-www-form-urlencoded.");
    }
    const declared = Number(req.headers["content-length"] ?? 0);
    if (Number.isFinite(declared) && declared > limits.maxBodyBytes) {
      throw new Refusal(413, "That request is too large.");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const b = chunk as Buffer;
      size += b.length;
      if (size > limits.maxBodyBytes) throw new Refusal(413, "That request is too large.");
      chunks.push(b);
    }
    return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  }

  const formObject = (p: URLSearchParams): Record<string, string> => {
    const o: Record<string, string> = {};
    for (const [k, v] of p) if (!(k in o)) o[k] = v;
    return o;
  };

  /** The presence proof for an approval or a reset; refuses an empty or malformed one. */
  function proofFrom(
    method: "passphrase" | "totp",
    secret: string,
    sessionId: string | undefined,
  ): unknown {
    if (secret.length === 0) {
      throw new Refusal(400, "This needs your passphrase or a one-time code. Nothing was changed.");
    }
    // vaultd counts wrong proofs per console session before it counts them globally (F11), so the
    // label names this session without giving vaultd the cookie: a hash, never the cookie itself.
    const label =
      sessionId === undefined
        ? undefined
        : `s-${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}`;
    const session = label === undefined ? {} : { session: label };
    if (method === "totp") {
      const code = secret.trim();
      if (!/^\d{6,8}$/.test(code)) throw new Refusal(400, "A one-time code is 6 to 8 digits.");
      return { method: "totp", code, ...session };
    }
    return { method: "passphrase", passphrase: secret, ...session };
  }

  const approverFrom = (by: string | undefined): string => {
    const name = by ?? approvers[0];
    if (name === undefined || !approvers.includes(name)) {
      throw new Refusal(400, "That approver is not on this console's list.");
    }
    return name;
  };

  const cookieOf = (req: IncomingMessage): string | undefined =>
    /(?:^|;\s*)hades_console=([A-Za-z0-9_-]{20,64})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1];

  async function afterDecision(card: ApprovalCard): Promise<string> {
    if (!deps.afterDecision) return "";
    try {
      return (await deps.afterDecision(card)) ?? "";
    } catch {
      return "The decision is recorded in the vault, but applying it to the company failed. Run hades status.";
    }
  }

  async function decideCard(
    res: ServerResponse,
    session: Session,
    sessionId: string,
    id: string,
    form: Record<string, string>,
  ): Promise<void> {
    const f = DecideForm.safeParse(form);
    if (!f.success) throw new Refusal(400, "That form is not valid.");
    const by = approverFrom(f.data.by);
    const card = await deps.backend.get(id);
    if (!card) throw new Refusal(404, "No such card.");
    if (card.status !== "pending") {
      throw new Refusal(409, `This card is already ${card.status}.`);
    }
    // No proof, no approval, whatever the card says it needs.
    const stepUp =
      f.data.decision === "approve"
        ? proofFrom(f.data.method, f.data.secret, sessionId)
        : undefined;
    let decided: ApprovalCard;
    try {
      decided = await deps.backend.decide(id, {
        decision: f.data.decision,
        by,
        ...(stepUp !== undefined ? { stepUp } : {}),
      });
    } catch (e) {
      const d = describe(e);
      if (d.stepUp && ++session.failures >= limits.maxFailedStepUps) {
        sessions.drop(sessionId);
        send(
          res,
          403,
          layout({
            title: "Session closed",
            body: messageBody("error", "Too many wrong proofs. Open a new launch link.", []),
          }),
          undefined,
          { "set-cookie": `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` },
        );
        return;
      }
      throw e;
    }
    session.failures = 0;
    const note = await afterDecision(decided);
    const waiting =
      decided.status === "pending" && decided.requires.secondApprover
        ? " A second approver is still needed."
        : "";
    await page(res, 200, {
      title: f.data.decision === "approve" ? "Approval recorded" : "Denial recorded",
      nav: "inbox",
      body: messageBody(
        "ok",
        `Card ${decided.id} is now ${decided.status}.${waiting} ${note}`.trim(),
        [
          { href: "/", label: "Back to the inbox" },
          { href: `/cards/${encodeURIComponent(decided.id)}`, label: "View the card" },
        ],
      ),
    });
  }

  async function route(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    host: string,
  ): Promise<void> {
    const path = url.pathname;
    const method = req.method ?? "GET";
    if (method !== "GET" && method !== "POST") return text(res, 405, "Method not allowed");

    // Static files carry nothing private and need no session.
    if (method === "GET" && path === "/static/console.css") {
      return send(res, 200, CONSOLE_CSS, "text/css; charset=utf-8");
    }
    if (method === "GET" && path === "/static/console.js") {
      return send(res, 200, CONSOLE_JS, "text/javascript; charset=utf-8");
    }
    if (method === "GET" && path === "/favicon.ico") return send(res, 204, "", "image/x-icon");

    if (method === "GET" && path === "/launch") {
      const session = sessions.redeem(url.searchParams.get("key") ?? "");
      if (!session) {
        return send(
          res,
          403,
          layout({
            title: "Launch link not valid",
            body: messageBody(
              "error",
              "This link was already used or has expired. Run hades console again for a new one.",
              [],
            ),
          }),
        );
      }
      return send(res, 303, "", "text/plain; charset=utf-8", {
        location: "/",
        "set-cookie":
          `${COOKIE}=${session.id}; HttpOnly; SameSite=Strict; Path=/; ` +
          `Max-Age=${Math.floor(limits.sessionMaxMs / 1000)}`,
      });
    }

    const sessionId = cookieOf(req);
    const session = sessions.get(sessionId);
    if (!session || !sessionId) {
      return send(
        res,
        401,
        layout({
          title: "Sign in with the launch link",
          body: messageBody(
            "error",
            "Open the link that hades console printed. It works once.",
            [],
          ),
        }),
      );
    }

    if (method === "POST") {
      // A browser sends Origin on every form post. No Origin, or a different one, is not our page.
      const origin = req.headers.origin;
      if (typeof origin !== "string" || origin.toLowerCase() !== `http://${host}`) {
        throw new Refusal(403, "Cross-origin request refused.");
      }
      const site = req.headers["sec-fetch-site"];
      if (site !== undefined && site !== "same-origin") {
        throw new Refusal(403, "Cross-site request refused.");
      }
    }

    const card = CARD_PATH.exec(path);
    const now = clock.now();

    if (method === "GET") {
      if (path === "/") {
        const show = url.searchParams.get("show") === "decided" ? "decided" : "pending";
        const all = await deps.backend.list(show === "pending" ? { status: "pending" } : undefined);
        const cards =
          show === "pending"
            ? all
                .filter((c) => c.status === "pending" && Date.parse(c.expiresAt) > now.getTime())
                .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt))
            : all
                .filter((c) => c.status !== "pending")
                .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
                .slice(0, 100);
        const digest =
          show === "pending" ? await deps.backend.digest().catch(() => undefined) : undefined;
        return page(res, 200, {
          title: show === "pending" ? "Inbox" : "Decided cards",
          nav: show === "pending" ? "inbox" : "decided",
          body: inboxBody(cards, now, show, digest),
        });
      }
      if (card && !card[2]) {
        const c = await deps.backend.get(card[1] as string);
        if (!c) throw new Refusal(404, "No such card.");
        return page(res, 200, {
          title: c.title,
          nav: "inbox",
          body: cardBody(c, { csrf: session.csrf, approvers, now }),
        });
      }
      if (path === "/budget") {
        const view = deps.budgets ? await deps.budgets() : undefined;
        return page(res, 200, { title: "Budget", nav: "budget", body: budgetBody(view) });
      }
      if (path === "/kill") {
        const state = await deps.backend.killState();
        return page(res, 200, {
          title: "Kill switch",
          nav: "kill",
          body: killBody(state, { csrf: session.csrf, approvers }),
        });
      }
      return text(res, 404, "Not found");
    }

    // POST from here on: the body is read only after Origin and the session are known good.
    if (!(card && card[2]) && path !== "/kill" && path !== "/kill/reset") {
      return text(res, 404, "Not found");
    }
    const params = await readForm(req);
    if (!sessions.csrfOk(session, params.get("csrf"))) {
      throw new Refusal(
        403,
        "The form's security token is missing or wrong. Reload and try again.",
      );
    }
    const form = formObject(params);

    if (card && card[2]) return decideCard(res, session, sessionId, card[1] as string, form);

    if (path === "/kill") {
      const f = KillForm.safeParse(form);
      if (!f.success) throw new Refusal(400, "Give a reason and tick the confirmation box.");
      await deps.backend.killAll(f.data.reason);
      return page(res, 200, {
        title: "Kill switch engaged",
        nav: "kill",
        body: messageBody("ok", "Every token is revoked and no new one will be issued.", [
          { href: "/kill", label: "Kill switch page" },
        ]),
      });
    }

    // /kill/reset
    const f = ResetForm.safeParse(form);
    if (!f.success) throw new Refusal(400, "That form is not valid.");
    const by = approverFrom(f.data.by);
    const proof = proofFrom(f.data.method, f.data.secret, sessionId);
    try {
      await deps.backend.resetKill(by, proof);
    } catch (e) {
      if (describe(e).stepUp && ++session.failures >= limits.maxFailedStepUps) {
        sessions.drop(sessionId);
      }
      throw e;
    }
    session.failures = 0;
    return page(res, 200, {
      title: "Kill switch reset",
      nav: "kill",
      body: messageBody("ok", "New tokens can be issued again.", [{ href: "/", label: "Inbox" }]),
    });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = String(req.headers.host ?? "").toLowerCase();
    // DNS rebinding: a page on another name that points at 127.0.0.1 still sends its own Host.
    if (!host || !allowedHosts().includes(host)) return text(res, 403, "Unknown host");
    const target = req.url ?? "/";
    if (!target.startsWith("/") || target.startsWith("//")) return text(res, 400, "Bad request");
    let url: URL;
    try {
      url = new URL(target, `http://${host}`);
    } catch {
      return text(res, 400, "Bad request");
    }
    try {
      await route(req, res, url, host);
    } catch (e) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const d = describe(e);
      // Unexpected errors say nothing about themselves: the message could name a path or a value.
      const message = d.status === 500 ? "internal error" : plain(d.message);
      send(
        res,
        d.status,
        layout({
          title: d.status === 403 ? "Refused" : "Not done",
          nav: "inbox",
          body: messageBody("error", message),
        }),
      );
    }
  }

  return {
    handler: (req, res) => {
      void handle(req, res).catch(() => {
        if (!res.headersSent) text(res, 500, "internal error");
        else res.destroy();
      });
    },
    newLaunchKey: () => sessions.newLaunchKey(),
    sessionCount: () => sessions.size(),
  };
}
