/**
 * Aho-Corasick multi-pattern matcher over UTF-16 code units. Build is O(total pattern length);
 * a scan is O(text length + matches), whatever the patterns, so thousands of secret variants
 * cost the same per character as one. Written from the textbook description.
 *
 * `scan` reports, for every end position, the LONGEST pattern ending there. That is all a
 * redactor needs: shorter matches ending at the same place are covered by the longer one.
 */
export class AhoCorasick {
  // Sparse goto function: node -> (code unit -> node). Node 0 is the root.
  readonly #goto: Map<number, number>[] = [new Map()];
  #fail: Int32Array = new Int32Array(1);
  /** Length of the longest pattern that ends at this node (own or via failure links), 0 if none. */
  #best: Int32Array = new Int32Array(1);
  readonly #own: number[] = [0];
  #built = false;
  #count = 0;
  #maxLen = 0;

  get patternCount(): number {
    return this.#count;
  }

  get maxPatternLength(): number {
    return this.#maxLen;
  }

  add(pattern: string): void {
    if (this.#built) throw new Error("automaton is already built");
    if (pattern.length === 0) return;
    let node = 0;
    for (let i = 0; i < pattern.length; i++) {
      const c = pattern.charCodeAt(i);
      let next = this.#goto[node]!.get(c);
      if (next === undefined) {
        next = this.#goto.length;
        this.#goto.push(new Map());
        this.#own.push(0);
        this.#goto[node]!.set(c, next);
      }
      node = next;
    }
    this.#own[node] = Math.max(this.#own[node]!, pattern.length);
    this.#maxLen = Math.max(this.#maxLen, pattern.length);
    this.#count++;
  }

  build(): this {
    const n = this.#goto.length;
    this.#fail = new Int32Array(n);
    this.#best = Int32Array.from(this.#own);
    const queue: number[] = [];
    for (const child of this.#goto[0]!.values()) queue.push(child);
    for (let head = 0; head < queue.length; head++) {
      const node = queue[head]!;
      for (const [c, child] of this.#goto[node]!) {
        let f = this.#fail[node]!;
        while (f !== 0 && !this.#goto[f]!.has(c)) f = this.#fail[f]!;
        const target = this.#goto[f]!.get(c);
        this.#fail[child] = target !== undefined && target !== child ? target : 0;
        this.#best[child] = Math.max(this.#best[child]!, this.#best[this.#fail[child]!]!);
        queue.push(child);
      }
    }
    this.#built = true;
    return this;
  }

  /** Calls `onMatch(start, end)` (end exclusive) for the longest match ending at each position. */
  scan(text: ArrayLike<number>, onMatch: (start: number, end: number) => void): void {
    if (!this.#built) throw new Error("automaton is not built");
    let node = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!;
      while (node !== 0 && !this.#goto[node]!.has(c)) node = this.#fail[node]!;
      node = this.#goto[node]!.get(c) ?? 0;
      const len = this.#best[node]!;
      if (len > 0) onMatch(i + 1 - len, i + 1);
    }
  }

  /**
   * Scans a string while skipping every code unit for which `ignore` is true: skipped units are
   * neither matched nor counted, so a pattern matches text that has whitespace (or invisible
   * characters) wedged into it. Offsets passed to `onMatch` are indexes into the ORIGINAL
   * string: `start` is where the first matched unit sits and `end` is one past the last, so the
   * span covers the skipped units in between. Memory is a ring of `maxPatternLength` indexes,
   * not a copy of the text. Matches arrive in non-decreasing `end` order.
   */
  scanIgnoring(
    text: string,
    ignore: (c: number) => boolean,
    onMatch: (start: number, end: number) => void,
  ): void {
    if (!this.#built) throw new Error("automaton is not built");
    if (this.#count === 0) return;
    const size = this.#maxLen + 1;
    const ring = new Int32Array(size);
    let node = 0;
    let kept = 0; // Units fed to the automaton so far.
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (ignore(c)) continue;
      ring[kept % size] = i;
      kept++;
      while (node !== 0 && !this.#goto[node]!.has(c)) node = this.#fail[node]!;
      node = this.#goto[node]!.get(c) ?? 0;
      const len = this.#best[node]!;
      if (len > 0) onMatch(ring[(kept - len) % size]!, i + 1);
    }
  }
}
