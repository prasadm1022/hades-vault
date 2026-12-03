/**
 * In-process implementations of the two API surfaces, built from a vaultd core. The server
 * serves exactly these objects, so what a socket caller can do is what these allow and no more.
 */
import type { AuditPort, Grant, TokenRequest } from "@hades/schemas";
import { z } from "zod";
import { approvalDeciderFacade, approvalPortFacade } from "../approvals";
import {
  ceilingGrants,
  checkCeilingOptions,
  requireRootedCeiling,
  type TokenCeilingOptions,
} from "../ceiling";
import type { VaultdCore } from "../core";
import { TokenError } from "../errors";
import { narrow } from "../grants";
import { TokenRequestSchema } from "../tokens";
import { ApiError } from "./protocol";
import type { ConsoleApi, VaultPorts } from "./types";

const ACTOR = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const ACTION = /^[a-z][a-z0-9_-]{0,40}(\.[a-z0-9_-]{1,40}){0,4}$/;
const MAX_AUDIT_DATA_BYTES = 64 * 1024;

const noControl = (s: string): boolean =>
  ![...s].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);

export const AuditAppendInput = z.strictObject({
  actor: z.string().regex(ACTOR),
  action: z.string().max(200).regex(ACTION),
  subject: z.string().max(256).refine(noControl).optional(),
  data: z
    .record(z.string(), z.unknown())
    .refine((d) => JSON.stringify(d).length <= MAX_AUDIT_DATA_BYTES)
    .optional(),
});

export interface RuntimeApiDeps {
  core: VaultdCore;
  audit: AuditPort;
  /**
   * The user's own grant (for example the workspace roots), configured in vaultd and unreachable
   * from the runtime. One more layer on every token request, on top of `tokenCeiling`. It must set
   * filesystem `roots` on every grant, or the API is not created (F12).
   */
  ceiling?: Grant[];
  /**
   * TEST ONLY: create the API without a rooted `ceiling`. Never set it in a deployment: without
   * roots a token's file tools reach every path the vaultd user can (F12).
   */
  unsafeAllowUnrootedCeiling?: boolean;
  /**
   * Which tools and which reserved classes any token may hold. Applied to every request, always:
   * the default holds no reserved class and only the catalog's tools, so a caller that asks for
   * `*` with every class gets the safe subset. Reserved classes appear only if the operator lists
   * them in `allowReservedClasses` (finding F1).
   */
  tokenCeiling?: TokenCeilingOptions;
}

/** What the agent runtime may call. No decide, no redeem, no reset, no taint clearing. */
export function createRuntimeApi(deps: RuntimeApiDeps): VaultPorts {
  const { core } = deps;
  // A typo in the operator's ceiling fails here, at wiring time, not on the first token.
  checkCeilingOptions(deps.tokenCeiling);
  if (deps.ceiling) narrow([deps.ceiling]);
  if (deps.unsafeAllowUnrootedCeiling !== true) requireRootedCeiling(deps.ceiling);
  const gw = core.gateway;
  return {
    audit: {
      // Entries from the runtime are namespaced, so they cannot pass for vaultd's own records
      // (`gateway.allow`, `kill.reset`, `receipt.consumed`) when someone reads the log.
      append: async (entry) => {
        const p = AuditAppendInput.safeParse(entry);
        if (!p.success) throw new ApiError("bad-request", "invalid audit entry");
        return deps.audit.append({
          actor: `runtime:${p.data.actor}`,
          action: `runtime.${p.data.action}`,
          ...(p.data.subject !== undefined ? { subject: p.data.subject } : {}),
          ...(p.data.data !== undefined ? { data: p.data.data } : {}),
        });
      },
    },
    approvals: approvalPortFacade(core.approvals),
    tokens: {
      issue: async (req) => {
        // The caller's own request is validated first, so a request with no layers is refused
        // instead of becoming "the ceiling and nothing else". Then vaultd's layers are added
        // after the caller's: intersection can only narrow what the caller asked for.
        const p = TokenRequestSchema.safeParse(req);
        if (!p.success) throw new TokenError("invalid token request");
        const layers: Grant[][] = [
          ...p.data.layers,
          ceilingGrants(core.catalog, deps.tokenCeiling),
          ...(deps.ceiling ? [deps.ceiling] : []),
        ];
        return core.tokens.issue({ ...p.data, layers } as TokenRequest);
      },
      revoke: (jti) => core.tokens.revoke(jti),
      killAll: (reason) => core.tokens.killAll(reason),
    },
    gateway: {
      invoke: (call, token) => gw.invoke(call, token),
      authorize: (call, token) => gw.authorize(call, token),
      report: (call, token, result) => gw.report(call, token, result),
    },
    egress: gw.egressPort(),
  };
}

/** What the vault console may call. Every approval and reset carries a step-up proof. */
export function createConsoleApi(core: VaultdCore): ConsoleApi {
  return {
    ...approvalDeciderFacade(core.approvals),
    digest: () => core.approvals.digest(),
    killState: () => core.killSwitch.state(),
    killAll: (reason) => core.killSwitch.killAll(reason),
    resetKill: (by, stepUp) => core.killSwitch.reset(by, stepUp),
  };
}
