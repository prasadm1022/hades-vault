// SPDX-License-Identifier: MIT
// Copyright (c) hades-vault contributors. Written from scratch for this repository.

import type { ClockPort } from "@hades/schemas";

/**
 * Nothing in this package reads the wall clock. Time comes from bar timestamps or from an injected
 * ClockPort, and time only moves forward.
 */
export class ManualClock implements ClockPort {
  #ms: number;

  constructor(start: string | Date) {
    const ms = typeof start === "string" ? Date.parse(start) : start.getTime();
    if (!Number.isFinite(ms)) throw new TypeError("ManualClock: invalid start time");
    this.#ms = ms;
  }

  now(): Date {
    return new Date(this.#ms);
  }

  /** Move to an absolute time. Going backwards throws: a paper day cannot be replayed twice. */
  set(to: string | Date): void {
    const ms = typeof to === "string" ? Date.parse(to) : to.getTime();
    if (!Number.isFinite(ms)) throw new TypeError("ManualClock: invalid time");
    if (ms < this.#ms) throw new RangeError("ManualClock: time cannot move backwards");
    this.#ms = ms;
  }

  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0)
      throw new RangeError("ManualClock: advance by a non-negative amount");
    this.#ms += ms;
  }
}
