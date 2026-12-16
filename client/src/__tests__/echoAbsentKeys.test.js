// An echo that carries keys the local copy simply lacks (null on the server, absent here) changed nothing a feed reads.
//
// 2026-12-16 (user: "the performance of the transactions and of the app in general on first time runs of the day").
// A first load runs the TV episodes sync, which stamps each show's meta and broadcasts the whole stored row. The
// server's row spells every empty key out (`feed: null`, `fieldVisibility: null`, `viewId: null`, `linkedGroupId:
// null` …) where the tab's copy (thinned on the wire) has no key at all, and the comparison read null vs undefined as
// a change — "all" — so every open tab ran four extra whole-grid feed passes (~0.8s each on poms grid) for nothing.
import { describe, test, expect } from "vitest";
import { echoFeedScope } from "../state/bindSocketToStore";

const local = { id: "show", gridId: "g", moduleId: "m", parentId: "board", label: "Show", fields: { f: { value: 1 } }, meta: { a: 1 } };
const echo = { ...local, _id: "x", feed: null, fieldVisibility: null, viewId: null, linkedGroupId: null, dragMode: null,
  ownStyle: null, textmap: null, timestamp: "t", updatedAt: "u", meta: { a: 1, episodesSyncedAt: "now" } };

describe("an echo spelling out empty keys", () => {
  test("null where the local copy has no key is no change", () => {
    expect(echoFeedScope(echo, local, "g")).toBe("none");
  });
  test("a key that really changed still asks for a pass", () => {
    expect(echoFeedScope({ ...echo, parentId: "elsewhere" }, local, "g")).toBe("all");
    expect(echoFeedScope({ ...echo, feed: { enabled: true } }, local, "g")).toBe("all");
  });
  test("a value cleared to null is a change", () => {
    expect(echoFeedScope({ ...local, linkedGroupId: null }, { ...local, linkedGroupId: "lg" }, "g")).toBe("all");
  });
});
