import { describe, it, expect } from "vitest";
import { planOrphanSweep } from "../migrations/0510-sweep-orphan-copies.mjs";

const old = "2026-12-01T00:00:00Z";
const txt = (s) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: s }] }] });
const base = () => [
  { id: "live", parentId: "fold", occurrences: ["src"], createdAt: old },
  { id: "src", parentId: "live", textmap: txt("Journal prompt"), createdAt: old },
  { id: "o1", parentId: "never", occurrences: ["o1c"], createdAt: old },
  { id: "o1c", parentId: "o1", textmap: txt("Journal prompt"), createdAt: old },
];
const plan = (all, extra = {}) => planOrphanSweep({ all, folderIds: new Set(["fold"]), now: Date.parse("2026-12-17T00:00:00Z"), ...extra });

describe("0510 planOrphanSweep", () => {
  it("removes an orphan and its subtree when its text is a copy", () => {
    expect([...plan(base()).remove].sort()).toEqual(["o1", "o1c"]);
  });
  it("keeps one holding text found nowhere else", () => {
    const all = base(); all[3] = { ...all[3], textmap: txt("my own words") };
    const p = plan(all); expect(p.remove.size).toBe(0); expect(p.kept[0].why).toBe("holds text found nowhere else");
  });
  it("keeps one something outside names", () => {
    const all = [...base(), { id: "ref", parentId: "live", fields: { f: { value: "o1c" } }, createdAt: old }];
    expect(plan(all).kept[0].why).toBe("named from outside");
  });
  it("keeps a file that would lose its last placement", () => {
    const all = [...base(), { id: "art", parentId: "gone", moduleId: "mA", role: "artifact", createdAt: old }];
    expect(plan(all).kept.find((k) => k.id === "art").why).toBe("a file would lose its last placement");
  });
  it("leaves rows under a folder, listed rows, and anything under an hour old", () => {
    const all = [...base(), { id: "new", parentId: "never2", createdAt: "2026-12-16T23:30:00Z" }];
    const p = plan(all); expect(p.remove.has("live")).toBe(false); expect(p.remove.has("src")).toBe(false); expect(p.remove.has("new")).toBe(false);
  });
});
