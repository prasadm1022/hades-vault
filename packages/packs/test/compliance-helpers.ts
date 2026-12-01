import type { AuditPort } from "@hades/schemas";

/** An in-memory audit log. `failing` makes every append throw, to prove the gates fail closed. */
export class FakeAudit implements AuditPort {
  readonly entries: {
    actor: string;
    action: string;
    subject?: string | undefined;
    data: Record<string, unknown>;
  }[] = [];
  failing = false;

  async append(e: {
    actor: string;
    action: string;
    subject?: string;
    data?: Record<string, unknown>;
  }) {
    if (this.failing) throw new Error("audit log is down");
    const entry = { actor: e.actor, action: e.action, subject: e.subject, data: e.data ?? {} };
    this.entries.push(entry);
    return {
      seq: this.entries.length,
      ts: new Date(0).toISOString(),
      ...entry,
      prevHash: "0".repeat(64),
      hash: "1".repeat(64),
    };
  }
}

/** A clock a test moves by hand. */
export class TestClock {
  constructor(private t: string) {}
  now(): Date {
    return new Date(this.t);
  }
  set(t: string): void {
    this.t = t;
  }
}
