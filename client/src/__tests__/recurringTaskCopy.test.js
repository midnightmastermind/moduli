// A recurring task's copy for a day is that day's own: its own name, and not already ticked.
//
// 2026-12-17 (user: "why some completed tasks are still in the todo section when the page gets built" · "in schedule"
// · "and right now its written as appointment"). "Peer Support Group - Froedtert" recurs on Thursdays; it was ticked on
// Oct 23 and sits in Tasks › Done. `Schedule: Place Weekday Tasks` clones it into each Thursday's Todo, and every copy
// since arrived Completed (Completed On Oct 23) — the clone took every source field — and named "Appointment": copies
// share the source's MODULE (2026-10-21) and the task's name lives on its OCCURRENCE, which the clone never carried.
// User's pick: keep recurring, each day's copy fresh. `omitFields` names the fields a copy does not take.
import { describe, it, expect } from "vitest";
import { executeActionItem } from "../helpers/operationActions";

function world() {
  const task = { id: "task", moduleId: "m-appt", label: "Peer Support Group - Froedtert",
    fields: { done: { value: true }, doneOn: { value: "2026-10-23" }, wd: { value: "Thursday" }, dur: { value: 120 } }, occurrences: [] };
  const todo = { id: "todo", moduleId: "m-todo", occurrences: [] };
  const occurrencesById = { task, todo };
  const modulesById = {
    "m-appt": { id: "m-appt", role: "instance", label: "Appointment", fieldBindings: [] },
    "m-todo": { id: "m-todo", role: "container", label: "Todo", fieldBindings: [] },
  };
  const records = Object.values(occurrencesById).map((o) => ({ ...o, _ancestors: [] }));
  const $vars = { $allOccurrences: records, $allItems: records, $allInstances: [records[0]], $allContainers: [records[1]], $taskId: "task", $todoId: "todo", $day: "2026-12-17" };
  return { occurrencesById, modulesById, $vars };
}
const apply = (w, extra = {}) => executeActionItem("APPLY_TEMPLATE",
  { templateRef: "$taskId", rootParent: "$todoId", mode: "merge", defaultFields: { date: "$day" }, ...extra },
  w.$vars, { occurrencesById: w.occurrencesById, modulesById: w.modulesById, fieldsById: {} }) || [];
const copyOf = (updates) => updates.find((u) => u._effect === "CREATE_ITEM")?.instance;

describe("a recurring task's day copy", () => {
  it("carries the task's own name, not its module's", () => {
    expect(copyOf(apply(world())).label).toBe("Peer Support Group - Froedtert");
  });
  it("leaves out the fields the op names in omitFields", () => {
    const f = copyOf(apply(world(), { omitFields: ["done", "doneOn"] })).fields;
    expect(f.done).toBeUndefined();
    expect(f.doneOn).toBeUndefined();
    expect(f.wd.value).toBe("Thursday");
    expect(f.dur.value).toBe(120);
    expect(f.date.value).toBe("2026-12-17");
  });
  it("control: without omitFields every source field is copied", () => {
    expect(copyOf(apply(world())).fields.done.value).toBe(true);
  });
  it("a root renamed per apply still takes the new name", () => {
    expect(copyOf(apply(world(), { rootLabel: "literal:Thursday" })).label).toBe("Thursday");
  });
});
