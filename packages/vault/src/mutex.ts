/** FIFO async mutex: `run` callbacks execute one at a time, in call order. */
export class AsyncMutex {
  #tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T> | T): Promise<T> {
    const result = this.#tail.then(fn, fn);
    // The tail must never reject, or one failure would poison every later caller.
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
