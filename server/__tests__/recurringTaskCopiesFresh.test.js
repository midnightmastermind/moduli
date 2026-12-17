import { describe, it, expect } from "vitest";
import { findCloneSteps, planCopyRepairs } from "../migrations/0509-recurring-task-copies-fresh.mjs";

const src = { id: "task", label: "Peer Support Group - Froedtert", fields: { C: { value: true }, CO: { value: "2026-10-23" } } };
const copy = (id, co, label = null) => ({ id, label, meta: { appliedFromTemplateId: "task" }, fields: { C: { value: true }, CO: { value: co } } });

describe("0509", () => {
  it("unticks a copy that inherited the source's tick and names it", () => {
    expect(planCopyRepairs({ sources: [src], copies: [copy("a", "2026-10-23")], completedId: "C", completedOnId: "CO" }))
      .toEqual([{ id: "a", unset: ["fields.C", "fields.CO"], set: { label: "Peer Support Group - Froedtert" } }]);
  });
  it("leaves a copy ticked on its own day", () => {
    expect(planCopyRepairs({ sources: [src], copies: [copy("b", "2026-12-17", "Peer Support Group - Froedtert")], completedId: "C", completedOnId: "CO" })).toEqual([]);
  });
  it("finds the clone step however deep it sits", () => {
    const steps = [{ type: "if", then: [{ type: "loop", body: [{ type: "if", then: [{ config: { type: "APPLY_TEMPLATE", templateRef: "$task.id" } }] }] }] }, { config: { type: "APPLY_TEMPLATE", templateRef: "$tpl" } }];
    expect(findCloneSteps(steps)).toHaveLength(1);
  });
});
