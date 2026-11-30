/**
 * The kill switch. `killAll` bumps a global epoch: every token carries the epoch it was issued
 * in, so every earlier token is dead at once, and issuance is refused until a human resets with
 * step-up. State is persisted through the Store so a restart does not quietly revive tokens.
 */
import type { AuditPort, ClockPort } from "@hades/schemas";
import { KillSwitchError, StepUpError } from "./errors";
import type { PresenceVerifier } from "./stepup";
import type { Store } from "./store";
import { Mutex } from "./store";

export interface KillState {
  epoch: number;
  killed: boolean;
  reason?: string;
  at?: string;
}

const KEY = "kill/state";

export class KillSwitch {
  private readonly lock = new Mutex();

  constructor(
    private readonly deps: {
      store: Store;
      audit: AuditPort;
      clock: ClockPort;
      presence: PresenceVerifier;
    },
  ) {}

  async state(): Promise<KillState> {
    const s = await this.deps.store.get<KillState>(KEY);
    // A corrupt record fails closed: treated as killed.
    if (s === undefined) return { epoch: 0, killed: false };
    if (
      typeof s !== "object" ||
      s === null ||
      !Number.isInteger(s.epoch) ||
      typeof s.killed !== "boolean"
    ) {
      return { epoch: Number.MAX_SAFE_INTEGER, killed: true, reason: "corrupt kill-switch state" };
    }
    return s;
  }

  async killAll(reason: string): Promise<void> {
    await this.lock.run(async () => {
      const s = await this.state();
      const next: KillState = {
        epoch: Math.min(s.epoch + 1, Number.MAX_SAFE_INTEGER),
        killed: true,
        reason: String(reason).slice(0, 500),
        at: this.deps.clock.now().toISOString(),
      };
      await this.deps.store.put(KEY, next);
      await this.deps.audit.append({
        actor: "vaultd",
        action: "kill.all",
        data: { epoch: next.epoch, reason: next.reason },
      });
    });
  }

  /** Reset after a kill. Requires a step-up proof from a human; failures are audited too. */
  async reset(by: string, stepUp: unknown): Promise<void> {
    await this.lock.run(async () => {
      const r = await this.deps.presence.verify(by, stepUp);
      if (!r.ok) {
        await this.deps.audit.append({
          actor: by,
          action: "kill.reset-refused",
          data: { reason: r.reason },
        });
        throw new StepUpError(`step-up failed: ${r.reason}`);
      }
      const s = await this.state();
      // The epoch is not rolled back: tokens from before the kill stay dead after the reset.
      await this.deps.store.put(KEY, { epoch: s.epoch, killed: false } satisfies KillState);
      await this.deps.audit.append({ actor: by, action: "kill.reset", data: { epoch: s.epoch } });
    });
  }

  async assertLive(): Promise<number> {
    const s = await this.state();
    if (s.killed) throw new KillSwitchError("kill switch is engaged");
    return s.epoch;
  }
}
