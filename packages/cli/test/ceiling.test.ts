/** The grant the CLI hands vaultd as the user's own: always rooted, never a reserved class by default. */
import { resolve } from "node:path";
import { isReserved } from "@hades/schemas";
import { describe, expect, it } from "vitest";
import { operatorCeiling } from "../src/ceiling";

describe("operatorCeiling", () => {
  it("with no workspace pins the file tools to no roots at all, which means no file access", () => {
    const [g, ...rest] = operatorCeiling([]);
    expect(rest).toEqual([]);
    expect(g?.constraints).toEqual({ roots: [] });
    expect(g?.tool).toBe("*");
  });

  it("holds the file tools to the workspace, as an absolute path", () => {
    const [g] = operatorCeiling(["./some/../work"]);
    expect(g?.constraints.roots).toEqual([resolve("./work")]);
  });

  it("allows no reserved class unless the operator names it", () => {
    expect(operatorCeiling([])[0]?.classes.some((c) => isReserved(c))).toBe(false);
    const withDeploys = operatorCeiling([], ["cloud-resource"])[0]?.classes ?? [];
    expect(withDeploys.filter((c) => isReserved(c))).toEqual(["cloud-resource"]);
    expect(withDeploys).toContain("write-external");
  });
});
