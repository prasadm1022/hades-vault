import {
  BudgetEnvelope,
  Charter,
  Employee,
  Goal,
  Team,
} from "@hades/schemas";
import type { z } from "zod";
import { CardLink, Decision, LevelRecord, OrgTicket, SopRunState, Veto } from "../model";

/** Equality filter on top-level fields. Only defined values are compared. */
export type Where<T> = Partial<{ [K in keyof T]: T[K] extends string | number | boolean ? T[K] : never }>;

export interface Collection<T extends { id: string }> {
  get(id: string): T | undefined;
  /** Like get, but throws OrgError "not-found". */
  require(id: string): T;
  /** Insert or replace. Validated with the entity schema; invalid records are refused. */
  put(value: T): T;
  delete(id: string): boolean;
  /** Ordered by id ascending (ids are time-sortable). */
  list(where?: Where<T>): T[];
}

/**
 * The org core's persistence. Methods are synchronous so a transaction can span several
 * collections atomically (node:sqlite is synchronous). Callers must not await inside one.
 */
export interface OrgStore {
  readonly goals: Collection<Goal>;
  readonly charters: Collection<Charter>;
  readonly tickets: Collection<OrgTicket>;
  readonly employees: Collection<Employee>;
  readonly teams: Collection<Team>;
  readonly budgets: Collection<BudgetEnvelope>;
  readonly sopRuns: Collection<SopRunState>;
  readonly decisions: Collection<Decision>;
  readonly vetoes: Collection<Veto>;
  readonly cardLinks: Collection<CardLink>;
  readonly levels: Collection<LevelRecord>;
  /** Run `fn` atomically: every write inside commits together or not at all. Nests. */
  transaction<R>(fn: () => R): R;
  close(): void;
}

export const COLLECTIONS = {
  goals: Goal,
  charters: Charter,
  tickets: OrgTicket,
  employees: Employee,
  teams: Team,
  budgets: BudgetEnvelope,
  sopRuns: SopRunState,
  decisions: Decision,
  vetoes: Veto,
  cardLinks: CardLink,
  levels: LevelRecord,
} as const satisfies Record<keyof Omit<OrgStore, "transaction" | "close">, z.ZodType>;

export type CollectionName = keyof typeof COLLECTIONS;

export const COLLECTION_NAMES = Object.keys(COLLECTIONS) as CollectionName[];

export const matches = <T>(v: T, where: Where<T> | undefined): boolean => {
  if (!where) return true;
  for (const [k, want] of Object.entries(where)) {
    if (want === undefined) continue;
    if ((v as Record<string, unknown>)[k] !== want) return false;
  }
  return true;
};
