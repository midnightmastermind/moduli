// client/src/__tests__/createModuleStaysInSweep.test.js
//
// A CREATE's new module belongs to the sweep that made it, never to the store.
//
// 2026-12-12: poms grid's Schedule showed an empty box ("Drop containers here").
// Today's day column existed, was listed, held its 50 slots, and pointed at a
// module that was never written: no module row, no transaction naming it. Its
// label was null, which is what CREATE_ITEM writes when the CREATE found an
// EXISTING module by name and minted none.
//
// The mechanism: CREATE publishes the module it mints onto `context.state.modules`
// so a later CREATE in the same sweep reuses it. The sweep's live context was a
// shallow copy, so `context.state` WAS the store's state object, and the write
// landed there. A sweep whose effects are then discarded (a newer date step
// supersedes it, an early load pass drops an op's writes) leaves that module in
// the store with no create ever sent. The next sweep finds it by name, places
// the column on its id, and sends only the occurrence.
import { describe, it, expect } from "vitest";
import { runMatchingOperations } from "../helpers/operationExecutor";

const PAGE = "page";
const step = (id, config) => ({ id, type: "action", config });
const builder = {
  id: "b", name: "builder", enabled: true, triggers: [{ type: "onLoad", priority: 1 }],
  pipeline: { steps: [step("c", { type: "CREATE", role: "container", kind: "board", name: "literal:Schedule - Today", parent: PAGE, itemIdVar: "$col" })] },
};

function ctxOver(state) {
  return {
    state,
    occurrencesById: { [PAGE]: { id: PAGE, moduleId: "mP", occurrences: [], fields: {} } },
    modulesById: { mP: { id: "mP", role: "page", label: "Schedule" } },
    fieldsById: {},
    operationsById: { b: builder },
  };
}

const creates = (out) => out.filter((e) => e._effect === "CREATE_ITEM");

describe("a CREATE's minted module", () => {
  it("is not written onto the caller's state", () => {
    const store = { grid: { _id: "g" }, gridId: "g", modules: [{ id: "mP", role: "page", label: "Schedule" }] };
    const before = store.modules;
    const out = runMatchingOperations([builder], null, null, ctxOver(store));
    expect(creates(out).length, "the builder created nothing — fixture shape wrong").toBe(1);
    expect(store.modules).toBe(before);
    expect(store.modules.some((m) => m.label === "Schedule - Today")).toBe(false);
  });

  it("a second sweep after a discarded one still mints (and sends) its own module", () => {
    const store = { grid: { _id: "g" }, gridId: "g", modules: [{ id: "mP", role: "page", label: "Schedule" }] };
    runMatchingOperations([builder], null, null, ctxOver(store)); // effects discarded: never applied
    const out = runMatchingOperations([builder], null, null, ctxOver(store));
    const [c] = creates(out);
    expect(c.templateExists).toBeFalsy();
    expect(c.template?.id, "the CREATE placed a module nothing will create").toBeTruthy();
    expect(c.template.id).toBe(c.instance.templateId);
  });

  it("two CREATEs of one name in ONE sweep still share a module", () => {
    const twice = { ...builder, pipeline: { steps: [
      step("c1", { type: "CREATE", role: "container", name: "literal:Same", parent: PAGE }),
      step("c2", { type: "CREATE", role: "container", name: "literal:Same", parent: PAGE }),
    ] } };
    const store = { grid: { _id: "g" }, gridId: "g", modules: [] };
    const ctx = ctxOver(store); ctx.operationsById = { b: twice };
    const [a, b] = creates(runMatchingOperations([twice], null, null, ctx));
    expect(a.instance.templateId).toBe(b.instance.templateId);
  });
});
