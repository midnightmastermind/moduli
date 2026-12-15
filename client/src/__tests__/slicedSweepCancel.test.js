// A superseded sliced sweep stops at its next slice instead of computing to the end (2026-12-15: a first-of-day
// date snap started four date-step sweeps; three were discarded after ~2s of work).
import { describe, it, expect } from "vitest";
import { runMatchingOperationsSliced } from "../helpers/operationExecutor";

const op = (id) => ({ id, name: id, enabled: true, triggers: [{ type: "onLoad", priority: 1 }],
  pipeline: { steps: [{ id: "s", type: "action", config: { type: "SHOW_VALUE", value: "literal:1" } }] } });
const ctx = () => ({ state: { modules: [] }, occurrencesById: {}, modulesById: {}, fieldsById: {}, operationsById: {} });

describe("a sliced sweep can be cancelled", () => {
  it("runs every op when nothing cancels it (control)", async () => {
    const ran = [];
    await runMatchingOperationsSliced([op("a"), op("b"), op("c")], null, null, ctx(),
      { onSuccess: (o) => ran.push(o?.id ?? o) }, { budgetMs: 0, yieldFn: async () => {} });
    expect(ran.length).toBe(3);
  });

  it("stops at the next slice once cancelled, and returns nothing", async () => {
    const ran = []; let cancel = false;
    const out = await runMatchingOperationsSliced([op("a"), op("b"), op("c")], null, null, ctx(),
      { onSuccess: (o) => ran.push(o?.id ?? o) }, { budgetMs: 0, yieldFn: async () => { cancel = true; }, cancelled: () => cancel });
    expect(ran.length).toBe(1);
    expect(out).toEqual([]);
  });
});
