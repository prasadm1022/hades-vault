import { ConnectorError } from "./errors";

export interface Page<T> {
  items: T[];
  /** Opaque cursor for the next page; absent on the last. */
  next?: string | undefined;
}

export interface PaginateOptions {
  /** Pages to fetch at most. Default 100. */
  maxPages?: number;
  /** Items to yield at most. Default 10 000. */
  maxItems?: number;
}

/**
 * Walk a cursor-paged listing. A service that repeats a cursor, or never ends, cannot trap the
 * caller: a repeated cursor throws `pagination-loop`, and the page and item caps throw
 * `pagination-limit`. Items come out in page order, each page's items in order.
 */
export async function* paginate<T>(
  fetchPage: (cursor: string | undefined) => Promise<Page<T>>,
  o: PaginateOptions = {},
): AsyncGenerator<T> {
  const maxPages = o.maxPages ?? 100;
  const maxItems = o.maxItems ?? 10_000;
  const seen = new Set<string>();
  let cursor: string | undefined;
  let count = 0;
  for (let page = 0; ; page++) {
    if (page >= maxPages) throw new ConnectorError("pagination-limit");
    const r = await fetchPage(cursor);
    for (const item of r.items) {
      if (++count > maxItems) throw new ConnectorError("pagination-limit");
      yield item;
    }
    if (r.next === undefined || r.next === "") return;
    if (seen.has(r.next)) throw new ConnectorError("pagination-loop");
    seen.add(r.next);
    cursor = r.next;
  }
}

export async function collect<T>(
  fetchPage: (cursor: string | undefined) => Promise<Page<T>>,
  o?: PaginateOptions,
): Promise<T[]> {
  const out: T[] = [];
  for await (const item of paginate(fetchPage, o)) out.push(item);
  return out;
}
