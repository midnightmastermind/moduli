// A copy made from a copy names the ORIGINAL as its source and joins the original's link group.
//
// 2026-12-17 (user: "they should be part of the shared link group that has the original (unless deleted)" · "we
// should have the shared link group pointed at the module correct"). On poms grid 333 copies named another copy as
// their source — Duration Copies copied the start slot's copy, not the appointment — and 315 were not in the
// original's group, so a tick did not reach it. A group stays inside one module (all 1,870 groups do).
import { describe, it, expect } from "vitest";
import { executeActionItem } from "../helpers/operationActions";

function world({ origGroup = "lg-orig", copyGroup = "lg-orig" } = {}) {
  const occurrencesById = {
    orig: { id: "orig", moduleId: "m", label: "Cook shift", linkedGroupId: origGroup, fields: { d: { value: 360 } }, occurrences: [] },
    day: { id: "day", moduleId: "m", label: "Cook shift", linkedGroupId: copyGroup, parentId: "s9", meta: { copyLinkSource: "orig", datedWork: true }, fields: { d: { value: 360 } }, occurrences: [] },
    s10: { id: "s10", moduleId: "ms", occurrences: [] },
  };
  const records = Object.values(occurrencesById);
  return { occurrencesById, $vars: { $allItems: records, $allOccurrences: records, $src: "day", $slot: "s10" } };
}
const copy = (w, extra = {}) => executeActionItem("COPY_LINK", { sourceId: "$src", parent: "$slot", recursive: false, ...extra },
  w.$vars, { occurrencesById: w.occurrencesById, modulesById: { m: { id: "m", role: "instance" } }, fieldsById: {} }) || [];
const made = (u) => u.find((e) => e._effect === "CREATE_ITEM").instance;

describe("a copy of a copy", () => {
  it("names the original as its source", () => {
    expect(made(copy(world())).meta.copyLinkSource).toBe("orig");
  });
  it("joins the original's group, not the copy's", () => {
    expect(made(copy(world({ copyGroup: "lg-day" }))).linkedGroupId).toBe("lg-orig");
  });
  it("an original with no group gets one, and the copy joins it", () => {
    const u = copy(world({ origGroup: null, copyGroup: null }));
    expect(made(u).linkedGroupId).toBe("lg-orig");
    expect(u.some((e) => e._effect === "UPDATE_OCCURRENCE" && e.occurrence.id === "orig" && e.occurrence.linkedGroupId === "lg-orig")).toBe(true);
  });
  it("a deleted original: the copy's own source is used", () => {
    const w = world(); delete w.occurrencesById.orig; w.$vars.$allItems = w.$vars.$allOccurrences = Object.values(w.occurrencesById);
    expect(made(copy(w)).meta.copyLinkSource).toBe("day");
  });
  it("control: a copy of an original names it", () => {
    const w = world(); w.$vars.$src = "orig";
    expect(made(copy(w)).meta.copyLinkSource).toBe("orig");
  });
});
