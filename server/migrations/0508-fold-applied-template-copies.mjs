// 0508 — copies a template minted before 2026-10-21 go back to the module they were copied from.
//
// User, 2026-12-10: the + menu's search listed four "Walk"s and five "Drink"s — *"is there anyway to show the
// module for it, instead of the instance? shouldnt that lessen the search results?"* → *"yes lets do that"*.
// The search already lists modules; the extra ones are separate modules. Until 2026-10-21 applying a template gave
// each copied node its OWN module. 0425 folded the ones stamped `meta.clonedFromModuleId`; these carry no such
// stamp (only `meta.templateModule: false`), so 0425 never saw them.
//
// Their placements DO record where they came from: `meta.appliedFromTemplateId` is the template node that was
// copied, and that node places the source module (the Walk copies → template node cJEF7CCUUyl0 → osJ6XDDNjFsy, the
// real Walk). So a module is folded into the module its template node places when:
//   · EVERY placement of it carries `appliedFromTemplateId` (a module also placed by hand is the user's own), and
//   · they all name nodes placing ONE module, which still exists and is not itself, and
//   · 0425's rule holds: same role, kind and settings apart from what can be carried (name, drag mode, style,
//     extra bindings — see 0425's planFolds).
// Chains (a copy of a copy) fold into the end of the chain. The fold itself is 0425's `applyFolds`: placements
// re-pointed, doc embeds re-pointed, the copy module deleted. Nothing is matched by name.
// Idempotent: a folded module no longer exists.

import { planFolds, applyFolds } from "./0425-template-copies-share-module.mjs";

export const id = "0508-fold-applied-template-copies";
export const describe = "Modules a template minted per copy before 2026-10-21 (found by their placements' appliedFromTemplateId, not by name) fold into the module the template node places: placements and doc embeds re-pointed, the copy module DELETED (0425's fold). Modules also placed by hand, pointing at several sources, or whose settings differ are left and listed.";
export const touches = ["modules", "occurrences"];

const CLONE_OF = "clonedFromModuleId";

/**
 * Which module each copy came from. PURE.
 * @param modules     every module on the grid
 * @param placements  every occurrence: { id, moduleId, meta }
 * @returns {{ sourceOf: Map<copyId, sourceId>, skipped: {moduleId, label, why}[] }}
 */
export function planAppliedSources(modules, placements) {
  const modById = new Map(modules.map((m) => [m.id, m]));
  const occModule = new Map(placements.map((o) => [o.id, o.moduleId]));
  const byModule = new Map();
  for (const o of placements) {
    if (!o?.moduleId) continue;
    if (!byModule.has(o.moduleId)) byModule.set(o.moduleId, []);
    byModule.get(o.moduleId).push(o);
  }
  const direct = new Map(); const skipped = [];
  for (const [moduleId, list] of byModule) {
    const applied = list.filter((o) => o.meta?.appliedFromTemplateId);
    if (!applied.length) continue;
    const m = modById.get(moduleId);
    const label = m?.label ?? m?.name ?? null;
    if (!m || m.trashed) continue;
    const sources = new Set(applied.map((o) => occModule.get(o.meta.appliedFromTemplateId)).filter((s) => s && s !== moduleId));
    if (!sources.size) continue; // its template node places this very module: it IS the template's module
    if (applied.length < list.length) { skipped.push({ moduleId, label, why: `${list.length - applied.length} placement(s) not from a template` }); continue; }
    if (sources.size > 1) { skipped.push({ moduleId, label, why: `copied from ${sources.size} different modules` }); continue; }
    const src = [...sources][0];
    if (!modById.get(src) || modById.get(src).trashed) { skipped.push({ moduleId, label, why: "source module gone" }); continue; }
    direct.set(moduleId, src);
  }
  // A copy of a copy folds into the end of the chain.
  const sourceOf = new Map();
  for (const copyId of direct.keys()) {
    let s = direct.get(copyId); const seen = new Set([copyId]);
    while (direct.has(s) && !seen.has(s)) { seen.add(s); s = direct.get(s); }
    if (seen.has(s)) { skipped.push({ moduleId: copyId, label: modById.get(copyId)?.label ?? null, why: "copy cycle" }); continue; }
    sourceOf.set(copyId, s);
  }
  return { sourceOf, skipped };
}

/** The modules list as 0425's planFolds reads it: only these copies carry a source stamp. PURE. */
export function stampSources(modules, sourceOf) {
  return modules.map((m) => {
    const meta = { ...(m.meta || {}) };
    delete meta[CLONE_OF];
    if (sourceOf.has(m.id)) meta[CLONE_OF] = sourceOf.get(m.id);
    return { ...m, meta };
  });
}

/**
 * 0425 adds to the source any binding a copy has that the source lacks, so no copy loses a field. That is right
 * for a hidden one; a VISIBLE one would appear on every placement of the source. On poms an "Exercise" copy
 * placed 36 times, each holding Time 1-3 values, would put three empty Time pills on the 319 other Exercise rows —
 * it is a different thing that shares a name, so it is kept. PURE.
 */
export function keepVisibleAdditions({ folds, kept }, modules = []) {
  const label = (id) => modules.find((m) => m.id === id)?.label ?? null;
  const out = { folds: [], kept: [...kept] };
  for (const f of folds) {
    const shown = (f.addBindings || []).filter((b) => !b.hidden);
    if (shown.length) out.kept.push({ copyId: f.copyId, sourceId: f.sourceId, label: label(f.copyId), why: `would show ${shown.length} more field(s) on the source` });
    else out.folds.push(f);
  }
  return out;
}

export async function up({ gridId, models, log, dryRun }) {
  const { Module, Occurrence } = models;
  const modules = await Module.find({ gridId }).lean();
  const placements = await Occurrence.find({ gridId }, { id: 1, moduleId: 1, meta: 1 }).lean();
  const { sourceOf, skipped } = planAppliedSources(modules, placements);
  const stamped = stampSources(modules, sourceOf);
  const { folds, kept } = keepVisibleAdditions(planFolds(stamped), stamped);
  const byLabel = {};
  for (const f of folds) { const l = stamped.find((m) => m.id === f.copyId)?.label ?? "(unnamed)"; byLabel[l] = (byLabel[l] || 0) + 1; }
  log(`copies found by appliedFromTemplateId: ${sourceOf.size} · fold ${folds.length} · settings differ ${kept.length} · skipped ${skipped.length}`);
  log(`  folding, by name: ${Object.entries(byLabel).sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l}×${n}`).join(", ")}`);
  for (const s of skipped) log(`  skipped ${s.label ?? "(unnamed)"}  ${s.moduleId}  (${s.why})`);
  return applyFolds({ gridId, models, log, dryRun, modules: stamped, folds, kept });
}
