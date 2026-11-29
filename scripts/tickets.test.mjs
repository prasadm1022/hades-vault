import { describe, expect, it } from "vitest";
import { nextTickets, renderIndex, validate } from "./tickets.mjs";

const t = (id, extra = {}, body = "## Acceptance criteria\n- [ ] works\n") => ({
  file: `${id}-x.md`,
  meta: {
    id,
    title: "T",
    phase: "P1",
    epic: "e",
    area: "packages/vault",
    status: "todo",
    priority: "p1",
    ...extra,
  },
  body,
});

describe("tickets", () => {
  it("accepts valid tickets", () => {
    expect(validate([t("HV-001"), t("HV-002", { depends_on: ["HV-001"] })])).toEqual([]);
  });
  it("rejects unknown dependencies and cycles", () => {
    expect(validate([t("HV-001", { depends_on: ["HV-009"] })]).join()).toMatch(/unknown ticket/);
    expect(
      validate([
        t("HV-001", { depends_on: ["HV-002"] }),
        t("HV-002", { depends_on: ["HV-001"] }),
      ]).join(),
    ).toMatch(/cycle/);
  });
  it("does not allow done with unticked criteria", () => {
    expect(validate([t("HV-001", { status: "done" })]).join()).toMatch(/not all ticked/);
    expect(
      validate([t("HV-001", { status: "done" }, "## Acceptance criteria\n- [x] works\n")]),
    ).toEqual([]);
  });
  it("lists only unblocked todo tickets", () => {
    const list = [
      t("HV-001", { status: "done" }, "## Acceptance criteria\n- [x] a\n"),
      t("HV-002", { depends_on: ["HV-001"] }),
      t("HV-003", { depends_on: ["HV-002"] }),
    ];
    expect(nextTickets(list).map((x) => x.meta.id)).toEqual(["HV-002"]);
  });
  it("renders an index", () => {
    expect(renderIndex([t("HV-001")])).toMatch(/\| \[HV-001\]/);
  });
});
