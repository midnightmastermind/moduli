import { describe, it, expect } from "vitest";
import { planAppliedSources, stampSources, keepVisibleAdditions } from "../migrations/0508-fold-applied-template-copies.mjs";
import { planFolds } from "../migrations/0425-template-copies-share-module.mjs";

const mod = (id, label, extra = {}) => ({ id, role: "instance", label, ...extra });
const occ = (id, moduleId, tpl) => ({ id, moduleId, meta: tpl ? { appliedFromTemplateId: tpl } : {} });

describe("0508 planAppliedSources", () => {
  // The shape found on poms: the real Walk, a template node placing it, and copies with their own modules.
  const modules = [mod("walk", "Walk"), mod("copyA", "Walk", { meta: { templateModule: false } }), mod("copyB", "Walk", { meta: { templateModule: false } })];
  const placements = [occ("home", "walk"), occ("tplNode", "walk"), occ("a1", "copyA", "tplNode"), occ("a2", "copyA", "tplNode"), occ("b1", "copyB", "tplNode")];

  it("folds each copy into the module its template node places", () => {
    const { sourceOf, skipped } = planAppliedSources(modules, placements);
    expect([...sourceOf]).toEqual([["copyA", "walk"], ["copyB", "walk"]]);
    expect(skipped).toEqual([]);
  });

  it("never matches by name: a same-named module with no template record is left alone", () => {
    const { sourceOf } = planAppliedSources([...modules, mod("drink2", "Walk")], [...placements, occ("d1", "drink2")]);
    expect(sourceOf.has("drink2")).toBe(false);
  });

  it("leaves a module that is also placed by hand", () => {
    const { sourceOf, skipped } = planAppliedSources(modules, [...placements, occ("byHand", "copyA")]);
    expect(sourceOf.has("copyA")).toBe(false);
    expect(skipped[0]).toMatchObject({ moduleId: "copyA", why: "1 placement(s) not from a template" });
  });

  it("leaves a module copied from two different modules", () => {
    const ms = [...modules, mod("other", "Walk")];
    const ps = [...placements, occ("tpl2", "other"), occ("a3", "copyA", "tpl2")];
    expect(planAppliedSources(ms, ps).sourceOf.has("copyA")).toBe(false);
  });

  it("does not fold the template's own module into itself", () => {
    const { sourceOf } = planAppliedSources([mod("t", "X")], [occ("n", "t"), occ("c", "t", "n")]);
    expect(sourceOf.size).toBe(0);
  });

  it("folds a copy of a copy into the end of the chain", () => {
    const ms = [mod("orig", "W"), mod("c1", "W"), mod("c2", "W")];
    const ps = [occ("n0", "orig"), occ("n1", "c1", "n0"), occ("n2", "c2", "n1")];
    expect(planAppliedSources(ms, ps).sourceOf.get("c2")).toBe("orig");
  });

  it("stampSources hands 0425's planFolds exactly these copies (an old 0425 stamp is not re-used)", () => {
    const ms = [...modules, mod("old", "Drink", { meta: { clonedFromModuleId: "walk" } })];
    const { sourceOf } = planAppliedSources(ms, placements);
    const { folds } = planFolds(stampSources(ms, sourceOf));
    expect(folds.map((f) => f.copyId).sort()).toEqual(["copyA", "copyB"]);
  });

  it("a copy whose settings differ is kept by 0425's rule", () => {
    const ms = [mod("walk", "Walk"), mod("copyA", "Walk", { kind: "doc" })];
    const { sourceOf } = planAppliedSources(ms, [occ("n", "walk"), occ("a", "copyA", "n")]);
    const { folds, kept } = planFolds(stampSources(ms, sourceOf));
    expect(folds).toEqual([]);
    expect(kept[0]).toMatchObject({ copyId: "copyA" });
  });
});

describe("0508 keepVisibleAdditions", () => {
  it("keeps a fold that would show a new field on the source; a hidden addition still folds", () => {
    const plan = { folds: [
      { copyId: "ex", sourceId: "orig", addBindings: [{ fieldId: "t1" }] },
      { copyId: "hy", sourceId: "orig2", addBindings: [{ fieldId: "seen", hidden: true }] },
      { copyId: "w", sourceId: "walk", addBindings: [] },
    ], kept: [] };
    const out = keepVisibleAdditions(plan, [{ id: "ex", label: "Exercise" }]);
    expect(out.folds.map((f) => f.copyId)).toEqual(["hy", "w"]);
    expect(out.kept).toEqual([{ copyId: "ex", sourceId: "orig", label: "Exercise", why: "would show 1 more field(s) on the source" }]);
  });
});
