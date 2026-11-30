/** Types only: what a runtime-facing and a console-facing caller can do, in or out of process. */
import type {
  ApprovalPort,
  AuditPort,
  EgressPort,
  GatewayPort,
  TokenIssuerPort,
} from "@hades/schemas";
import type { ApprovalDecider, Digest } from "../approvals";
import type { KillState } from "../killswitch";

/**
 * The runtime-facing surface: exactly the five ports, nothing that decides. `VaultClient`
 * implements it over a socket and `createRuntimeApi` in process; one contract suite covers both.
 */
export interface VaultPorts {
  audit: AuditPort;
  approvals: ApprovalPort;
  tokens: TokenIssuerPort;
  gateway: GatewayPort;
  egress: EgressPort;
}

/**
 * The console-facing surface: deciding cards, clearing taint, resetting the kill switch. Each
 * of those takes a step-up proof. The agent runtime is never given this.
 */
export interface ConsoleApi extends ApprovalDecider, Pick<ApprovalPort, "get" | "list" | "wait"> {
  digest(): Promise<Digest>;
  killState(): Promise<KillState>;
  killAll(reason: string): Promise<void>;
  resetKill(by: string, stepUp: unknown): Promise<void>;
}
