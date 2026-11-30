import type { z } from "zod";
import { fail } from "../errors";
import {
  COLLECTION_NAMES,
  COLLECTIONS,
  matches,
  type Collection,
  type CollectionName,
  type OrgStore,
  type Where,
} from "./types";

type Tables = Map<CollectionName, Map<string, string>>;

/**
 * In-memory store for tests and the offline demo. Records are kept as JSON strings so callers
 * never share object references with the store (same semantics as SQLite).
 */
export class MemoryOrgStore implements OrgStore {
  private tables: Tables = new Map(COLLECTION_NAMES.map((n) => [n, new Map()]));
  private depth = 0;

  readonly goals = this.collection("goals");
  readonly charters = this.collection("charters");
  readonly tickets = this.collection("tickets");
  readonly employees = this.collection("employees");
  readonly teams = this.collection("teams");
  readonly budgets = this.collection("budgets");
  readonly sopRuns = this.collection("sopRuns");
  readonly decisions = this.collection("decisions");
  readonly vetoes = this.collection("vetoes");
  readonly cardLinks = this.collection("cardLinks");
  readonly levels = this.collection("levels");

  private collection<N extends CollectionName>(
    name: N,
  ): Collection<z.infer<(typeof COLLECTIONS)[N]>> {
    type T = z.infer<(typeof COLLECTIONS)[N]>;
    const schema = COLLECTIONS[name] as unknown as z.ZodType<T>;
    const table = (): Map<string, string> => this.tables.get(name)!;
    const parse = (s: string): T => schema.parse(JSON.parse(s));
    const self: Collection<T> = {
      get: (id) => {
        const s = table().get(id);
        return s === undefined ? undefined : parse(s);
      },
      require: (id) => self.get(id) ?? fail("not-found", `${name}: ${id} not found`),
      put: (value) => {
        const v = schema.parse(value);
        table().set((v as { id: string }).id, JSON.stringify(v));
        return v;
      },
      delete: (id) => table().delete(id),
      list: (where?: Where<T>) =>
        [...table().entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([, s]) => parse(s))
          .filter((v) => matches(v, where)),
    };
    return self;
  }

  transaction<R>(fn: () => R): R {
    const snapshot: Tables = new Map([...this.tables].map(([k, m]) => [k, new Map(m)]));
    this.depth++;
    try {
      const out = fn();
      if (out instanceof Promise) {
        throw new TypeError("OrgStore.transaction: fn must be synchronous");
      }
      return out;
    } catch (e) {
      this.tables = snapshot;
      throw e;
    } finally {
      this.depth--;
    }
  }

  close(): void {
    /* nothing to release */
  }
}
