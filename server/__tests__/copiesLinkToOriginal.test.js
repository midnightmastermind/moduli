import { describe, it, expect } from "vitest";
import { rewriteDurationCopies, addFillerSkips, planCopyRelink } from "../migrations/0511-copies-link-to-the-original.mjs";

const TS = "ts";
const dcSteps = () => [{ type: "loop", body: [
  { type: "action", config: { type: "COPY_LINK", sourceId: "$orig.id", linked: false, omitFields: ["dur"], meta: { spanOf: "$orig.id" } } },
  { type: "loop", as: "$c", body: [{ type: "if", condition: { rules: [{ left: "$c.meta.spanOf", comparator: "IS_NOT_EMPTY" }] }, then: [
    { type: "if", condition: { rules: [{ left: "$wanted", comparator: "NOT_CONTAINS", right: `\${$c.meta.spanOf}|\${$c.fields.${TS}.value}` }] }, then: [{ config: { type: "DELETE" } }] }] }] },
] }];

describe("0511 Duration Copies", () => {
  it("makes linked fillers that take the group's values", () => {
    const s = dcSteps(); rewriteDurationCopies(s, TS);
    const c = s[0].body[0].config; expect(c.linked).toBeUndefined(); expect(c.omitFields).toBeUndefined();
  });
  it("judges a filler by the slot it sits in", () => {
    const s = dcSteps(); rewriteDurationCopies(s, TS);
    const then = s[0].body[1].body[0].then;
    expect(then[0].config).toMatchObject({ type: "FIND", itemVar: "$cSlot" });
    expect(then[1].condition.rules[0].right).toBe(`\${$c.meta.spanOf}|\${$cSlot.fields.${TS}.value}`);
  });
  it("is idempotent", () => {
    const s = dcSteps(); rewriteDurationCopies(s, TS); expect(rewriteDurationCopies(s, TS)).toEqual([]);
  });
});

describe("0511 addFillerSkips", () => {
  it("adds a filler skip beside a feed-copy skip, with the same prefix, once", () => {
    const steps = [{ type: "if", condition: { operator: "AND", rules: [{ left: "$appt.meta.feedSourceId", comparator: "IS_EMPTY" }] } },
      { config: { type: "FIND", predicate: { operator: "AND", rules: [{ left: "meta.occasion", comparator: "IS_EMPTY" }] } } }];
    expect(addFillerSkips(steps)).toBe(2);
    expect(steps[0].condition.rules[1]).toMatchObject({ left: "$appt.meta.spanOf", comparator: "IS_EMPTY" });
    expect(steps[1].config.predicate.rules[1]).toMatchObject({ left: "meta.spanOf" });
    expect(addFillerSkips(steps)).toBe(0);
  });
  it("leaves OR groups alone", () => {
    const steps = [{ type: "if", condition: { operator: "OR", rules: [{ left: "meta.feedSourceId", comparator: "IS_EMPTY" }] } }];
    expect(addFillerSkips(steps)).toBe(0);
  });
});

describe("0511 planCopyRelink", () => {
  const all = () => [
    { id: "appt", linkedGroupId: "lg-appt", fields: { dur: { value: 360 }, done: { value: true }, ts: { value: "9:00am" } } },
    { id: "day", linkedGroupId: "lg-appt", meta: { copyLinkSource: "appt", datedWork: true }, fields: {} },
    { id: "fill", linkedGroupId: null, meta: { copyLinkSource: "day", spanOf: "day" }, fields: { ts: { value: "10:00am" } } },
    { id: "dup", linkedGroupId: "lg-x", meta: { copyLinkSource: "fill", datedWork: true }, fields: {} },
  ];
  const dayColOf = () => "col";
  it("re-points a filler at the original, links it and gives it the group's values but its own slot", () => {
    const { updates } = planCopyRelink(all(), { timeSlotId: "ts", dateId: "date", dayColOf });
    expect(updates.get("fill")).toEqual({ "meta.copyLinkSource": "appt", linkedGroupId: "lg-appt", "fields.dur": { value: 360 }, "fields.done": { value: true } });
  });
  it("deletes a dated copy of a filler when the day holds the real one", () => {
    expect([...planCopyRelink(all(), { timeSlotId: "ts", dateId: "date", dayColOf }).deletes]).toEqual(["dup"]);
  });
  it("keeps it, re-pointed and regrouped, when the day has no real one", () => {
    const a = all().filter((o) => o.id !== "day").map((o) => o.id === "fill" ? { ...o, meta: { copyLinkSource: "appt", spanOf: "appt" } } : o);
    const p = planCopyRelink(a, { timeSlotId: "ts", dateId: "date", dayColOf });
    expect(p.deletes.size).toBe(0);
    expect(p.updates.get("dup")).toEqual({ "meta.copyLinkSource": "appt", linkedGroupId: "lg-appt" });
  });
  it("an original with no group gets one", () => {
    const a = all(); a[0].linkedGroupId = null;
    expect(planCopyRelink(a, { timeSlotId: "ts", dateId: "date", dayColOf }).updates.get("appt")).toEqual({ linkedGroupId: "lg-appt" });
  });
});

describe("0511 fillers of a deleted event", () => {
  it("are deleted with the dated copies made from them", () => {
    const a = [
      { id: "fill", meta: { copyLinkSource: "gone", spanOf: "gone" }, fields: {} },
      { id: "dup", linkedGroupId: "lg-fill", meta: { copyLinkSource: "fill", datedWork: true }, fields: {} },
      { id: "keep", meta: {}, fields: {} },
    ];
    expect([...planCopyRelink(a, { timeSlotId: "ts", dateId: "date", dayColOf: () => "col" }).deletes].sort()).toEqual(["dup", "fill"]);
  });
});
