// A TV sync run that added nothing tells the tabs about the show it stamped, and nothing else.
//
// 2026-12-16: every load ran the episodes sync over 32 shows; for each it re-sent the Episodes board and the Seasons
// board whole (unchanged — nothing was added), and every open tab re-ran its feeds for each one.
import { describe, test, expect } from "vitest";
import { rowsToAnnounce } from "../services/tvEpisodes.js";

const ctx = { container: { id: "episodes" }, seasonsBoard: { id: "seasons" } };

describe("rowsToAnnounce", () => {
  test("nothing added: only the show", () => {
    const docs = []; docs.seasonDocs = [];
    expect(rowsToAnnounce(ctx, { id: "show" }, docs)).toEqual(["show"]);
  });
  test("episodes added: their board and the seasons they joined", () => {
    const docs = [{ id: "e1" }]; docs.seasonDocs = []; docs.touchedSeasons = ["s1"];
    expect(rowsToAnnounce(ctx, { id: "show" }, docs)).toEqual(["episodes", "show", "s1"]);
  });
  test("a season added: the seasons board", () => {
    const docs = [{ id: "e1" }]; docs.seasonDocs = [{ id: "s2" }]; docs.touchedSeasons = ["s2"];
    expect(rowsToAnnounce(ctx, { id: "show" }, docs)).toEqual(["episodes", "seasons", "show", "s2"]);
  });
});
