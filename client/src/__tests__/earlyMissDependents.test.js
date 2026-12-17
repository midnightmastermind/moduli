// An operation whose writes name a row that a DROPPED operation made is dropped with it.
//
// 2026-12-17 (user: "why some completed tasks are still in the todo section when the page gets built" · "in schedule").
// The early load pass drops the writes of an operation that looked up a row not loaded yet, and runs it again once
// everything has arrived. Build Schedule was dropped that way — its new day column and Todo never sent — while Place
// Weekday Tasks and Place Dated Work, in the same pass, had already put copies into that Todo, and theirs were sent:
// copies whose parent never existed (two or three per Thursday in Mongo). Watched with writes blocked: five creates
// naming Todo `fe31b397`, and no create of it.
import { describe, it, expect } from "vitest";
import { keepEarlyEffects } from "../helpers/earlyMisses";

const create = (op, id, parentId) => ({ _effect: "CREATE_ITEM", _sourceOpId: op, instance: { id, parentId } });

describe("keepEarlyEffects", () => {
  it("drops the missed op's writes, and every op that wrote into what it made", () => {
    const misses = new Set(["build"]);
    const effects = [create("build", "todo", "col"), create("weekday", "copy", "todo"), create("other", "x", "elsewhere")];
    const kept = keepEarlyEffects(effects, misses);
    expect(kept.map((e) => e.instance.id)).toEqual(["x"]);
    expect([...misses].sort()).toEqual(["build", "weekday"]);
  });
  it("follows the chain: a write into a dependent's row goes too", () => {
    const misses = new Set(["build"]);
    const effects = [create("build", "todo", "col"), create("weekday", "copy", "todo"), { _effect: "UPDATE_ITEM_FIELD", _sourceOpId: "stamp", itemId: "copy" }];
    expect(keepEarlyEffects(effects, misses)).toEqual([]);
    expect(misses.has("stamp")).toBe(true);
  });
  it("control: with nothing missed every write is kept", () => {
    const effects = [create("build", "todo", "col"), create("weekday", "copy", "todo")];
    expect(keepEarlyEffects(effects, new Set())).toBe(effects);
  });
});
