// 0510 — instances whose parent was never created, and that nothing lists, are deleted with what they hold.
//
// User, 2026-12-17: *"yed"* (yes) to removing them. The early load pass dropped Build Schedule's new day column but
// sent the copies other operations had already put into it (fixed in the client the same day, helpers/earlyMisses):
// ~45 per first load of the day, 1,918 on poms grid (1,044 in December). Invisible — no parent, listed by nothing —
// but loaded with the grid every time.
//
// `scripts/sweepOrphans.js` declines any orphan holding content, on purpose (0035). These are swept anyway ONLY
// because each was measured to hold nothing that exists only here. A root goes, with its subtree, when:
//   · its parentId names no occurrence and no folder, nothing lists it, and it is over an hour old;
//   · nothing outside the subtree names any member (field values, text, operations, views, the grid);
//   · every text in the subtree also lives in an instance that is not being deleted;
//   · no member is a file whose module would be left with no placement.
// Anything else is listed and left. Idempotent.

import { decompressTextmap } from "../utils/textmapCompression.js";

export const id = "0510-sweep-orphan-copies";
export const describe = "Deletes instances whose parent was never created and that nothing lists (with their subtrees) — only where nothing refers to them, all their text exists elsewhere, and no file loses its last placement. The rest are listed and left.";
export const touches = ["occurrences"];

const HOUR = 3600e3;

export function textOf(o) {
  let tm = o?.textmap;
  try { tm = decompressTextmap(tm); } catch { /* plain */ }
  const out = [];
  const walk = (n) => { if (!n || typeof n !== "object") return; if (n.type === "text" && n.text) out.push(n.text); (n.content || []).forEach(walk); };
  walk(tm);
  return out.join("").trim();
}

/**
 * PURE. `all` = every occurrence on the grid (textmaps included), `folderIds` = every folder id, `elsewhere` = one
 * string holding operations, views and the grid document. Returns `{ remove: Set<id>, roots, kept: [{id, why}] }`.
 */
export function planOrphanSweep({ all, folderIds, elsewhere = "", now = Date.now() }) {
  const byId = new Map(all.map((o) => [o.id, o]));
  const listed = new Set();
  for (const o of all) for (const c of o.occurrences || []) listed.add(c);
  const kids = new Map();
  for (const o of all) if (o.parentId) { if (!kids.has(o.parentId)) kids.set(o.parentId, []); kids.get(o.parentId).push(o.id); }
  const subtree = (id) => {
    const out = new Set(); const st = [id];
    while (st.length) { const x = st.pop(); if (out.has(x) || !byId.has(x)) continue; out.add(x); st.push(...(byId.get(x).occurrences || []), ...(kids.get(x) || [])); }
    return out;
  };
  const roots = all.filter((o) => o.parentId && !byId.has(o.parentId) && !folderIds.has(o.parentId) && !listed.has(o.id)
    && (new Date(o.createdAt || 0).getTime() < now - HOUR));
  const subs = new Map(roots.map((r) => [r.id, subtree(r.id)]));
  const doomed = new Set(); for (const s of subs.values()) for (const x of s) doomed.add(x);

  const liveText = new Set(); const outsideRefs = [];
  for (const o of all) {
    if (doomed.has(o.id)) continue;
    const t = textOf(o); if (t) liveText.add(t);
    let tm = o.textmap; try { tm = decompressTextmap(tm); } catch { /* plain */ }
    outsideRefs.push(JSON.stringify(o.fields || {}), JSON.stringify(tm || ""), JSON.stringify(o.meta || {}));
  }
  const outside = outsideRefs.join("\n") + "\n" + elsewhere;
  const placements = new Map();
  for (const o of all) if (o.moduleId) placements.set(o.moduleId, (placements.get(o.moduleId) || 0) + 1);

  const remove = new Set(); const kept = [];
  for (const r of roots) {
    const s = subs.get(r.id); const members = [...s].map((x) => byId.get(x));
    const why =
      [...s].some((x) => outside.includes(x)) ? "named from outside"
      : members.some((m) => { const t = textOf(m); return t && !liveText.has(t); }) ? "holds text found nowhere else"
      : members.some((m) => m.role === "artifact" || m.kind === "artifact" ? (placements.get(m.moduleId) || 0) <= members.filter((y) => y.moduleId === m.moduleId).length : false) ? "a file would lose its last placement"
      : null;
    if (why) { kept.push({ id: r.id, why }); continue; }
    for (const x of s) remove.add(x);
  }
  return { remove, roots: roots.length, kept };
}

export async function up({ gridId, models, log, dryRun }) {
  const { Occurrence, Module } = models;
  const db = Occurrence.db;
  const all = await Occurrence.find({ gridId }).lean();
  // An artifact is known by its MODULE's role; stamp it on the row for the planner.
  const artMods = new Set((await Module.find({ gridId, role: "artifact" }, { id: 1 }).lean()).map((m) => m.id));
  for (const o of all) if (artMods.has(o.moduleId)) o.role = "artifact";
  const folderIds = new Set((await db.collection("folders").find({}, { projection: { id: 1 } }).toArray()).map((f) => f.id));
  const ops = await db.collection("operations").find({ gridId }).toArray();
  const views = await db.collection("views").find({}, { projection: { activeOccurrenceId: 1 } }).toArray();
  const grid = await db.collection("grids").findOne({ _id: new (await import("mongoose")).default.Types.ObjectId(gridId) });
  const { remove, roots, kept } = planOrphanSweep({ all, folderIds, elsewhere: JSON.stringify(ops) + JSON.stringify(views) + JSON.stringify(grid) });
  const byWhy = {}; for (const k of kept) byWhy[k.why] = (byWhy[k.why] || 0) + 1;
  log(`orphan roots ${roots} · instances to delete ${remove.size} · roots kept ${kept.length} ${JSON.stringify(byWhy)}`);
  for (const k of kept.slice(0, 30)) log(`  kept ${k.id} (${k.why})`);
  if (dryRun || !remove.size) return;
  const ids = [...remove];
  for (let i = 0; i < ids.length; i += 500) await Occurrence.deleteMany({ gridId, id: { $in: ids.slice(i, i + 500) } });
  log(`deleted ${ids.length}`);
}
