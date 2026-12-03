/**
 * The user's own grant, as the CLI hands it to vaultd: one more layer in every token, outside the
 * runtime's reach. Every tool and every class that is not reserved, with the file tools held to
 * `roots`. Layers intersect, so a reserved class (money, publishing, deploys and the rest) reaches
 * a token only if it is allowed here (`allowReserved`, the operator's explicit choice, empty by
 * default) and in vaultd's own `tokenCeiling`. An empty list means no file access at all, which is what a home with no workspace
 * gets: without roots a token's file roots are whatever its caller asked for, and vaultd refuses
 * to start with such a ceiling (F12).
 */
import { resolve } from "node:path";
import { ActionClass, isReserved, type Grant } from "@hades/schemas";

/** The folder the demo's scripted file tools pretend to work in. Nothing is read or written there. */
export const DEMO_WORKSPACE = "/srv/demo-workspace";

export function operatorCeiling(
  roots: readonly string[],
  allowReserved: readonly ActionClass[] = [],
): Grant[] {
  return [
    {
      tool: "*",
      classes: ActionClass.options.filter((c) => !isReserved(c) || allowReserved.includes(c)),
      constraints: { roots: roots.map((r) => resolve(r)) },
    },
  ];
}
