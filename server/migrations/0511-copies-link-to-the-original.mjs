// 0511 — every copy names the ORIGINAL and sits in its link group; filler copies are linked too.
//
// User, 2026-12-17: *"they should be part of the shared link group that has the original (unless deleted)"* · on
// the fillers (the later slots of a long event): "Link them, rewrite the op". A link group stays inside one module
// (all 1,870 on poms grid do). The executor now does this for every new copy (operationActions COPY_LINK); this
// migration brings the operations and the copies already made in line:
//   1. `Schedule: Duration Copies` makes LINKED fillers (no `linked:false`, no omitted fields), and its tidy-up judges
//      a filler by the SLOT IT SITS IN — a linked filler takes the group's Time Slot, so reading its own would delete
//      and remake every filler on each pass.
//   2. Every AND group (any operation) that skips feed copies or Occasions copies also skips fillers
//      (`meta.spanOf IS_EMPTY`): a filler is the same event shown again, so a tick counts once and Duration once, and
//      Place Dated Work stops placing a filler as dated work (82 such copies exist).
//   3. Data: a copy naming a copy is re-pointed at the original (the first that still exists); a filler or linked
//      copy joins the original's group (the original gets `lg-<id>` if it had none); a filler takes the group's values
//      except its own Time Slot and Date; a dated copy made FROM a filler is deleted when the day already holds the
//      real dated copy of that original, else re-pointed; a filler whose event no longer exists is deleted (Duration
//      Copies' own rule, which only runs on days that are shown) with any dated copy made from it.
// Idempotent.

export const id = "0511-copies-link-to-the-original";
export const describe = "Copies name the original and join its link group; Duration Copies makes linked fillers and judges them by their slot; every op skipping feed/Occasions copies also skips fillers; existing copies re-pointed, fillers linked, dated copies of fillers removed where the day has the real one.";
export const touches = ["operations", "occurrences"];

const walkSteps = (steps, fn) => { for (const s of steps || []) { fn(s); walkSteps(s.then, fn); walkSteps(s.else, fn); walkSteps(s.body, fn); } };
const walkGroups = (g, fn) => { if (!g || typeof g !== "object") return; if (Array.isArray(g.rules)) { fn(g); for (const r of g.rules) walkGroups(r, fn); } };

/** 1. PURE: rewrite Duration Copies' steps in place; returns what changed. */
export function rewriteDurationCopies(steps, timeSlotId) {
  const changed = [];
  walkSteps(steps, (s) => {
    const c = s.config;
    if (c?.type === "COPY_LINK" && c.meta?.spanOf) {
      if (c.linked === false) { delete c.linked; changed.push("filler copies are linked"); }
      if (c.omitFields) { delete c.omitFields; changed.push("fillers take the group's values"); }
    }
  });
  const oldKey = `\${$c.meta.spanOf}|\${$c.fields.${timeSlotId}.value}`;
  const newKey = `\${$c.meta.spanOf}|\${$cSlot.fields.${timeSlotId}.value}`;
  walkSteps(steps, (s) => {
    if (s.type !== "if" || !Array.isArray(s.then)) return;
    const i = s.then.findIndex((t) => t.type === "if" && (t.condition?.rules || []).some((r) => r.right === oldKey));
    if (i < 0) return;
    for (const r of s.then[i].condition.rules) if (r.right === oldKey) r.right = newKey;
    s.then.splice(i, 0, { id: "dc-slot-of-filler", type: "action", config: { type: "FIND", over: "$allContainers", first: true, itemVar: "$cSlot",
      predicate: { operator: "AND", rules: [{ id: "dc-slot-id", left: "id", comparator: "IS", right: "$c.parentId" }] } } });
    changed.push("tidy-up reads the filler's slot");
  });
  return changed;
}

/** 2. PURE: add `<prefix>meta.spanOf IS_EMPTY` beside every feed/Occasions skip. Returns the count added. */
export function addFillerSkips(steps) {
  let added = 0;
  const visitGroup = (g) => {
    if (String(g.operator || "AND").toUpperCase() !== "AND") return;
    const prefixes = new Set();
    for (const r of g.rules) { const m = typeof r?.left === "string" && r.comparator === "IS_EMPTY" && /^(.*)meta\.(feedSourceId|occasion)$/.exec(r.left); if (m) prefixes.add(m[1]); }
    for (const p of prefixes) {
      if (g.rules.some((r) => r?.left === `${p}meta.spanOf` && r.comparator === "IS_EMPTY")) continue;
      g.rules.push({ id: `skip-filler-${added}`, left: `${p}meta.spanOf`, comparator: "IS_EMPTY", right: "" });
      added++;
    }
  };
  walkSteps(steps, (s) => { walkGroups(s.condition, visitGroup); walkGroups(s.config?.predicate, visitGroup); walkGroups(s.config?.condition, visitGroup); });
  return added;
}

/** 3. PURE: the data writes. `all` = every occurrence (id, parentId, fields, meta, linkedGroupId). */
export function planCopyRelink(all, { timeSlotId, dateId, dayColOf }) {
  const byId = new Map(all.map((o) => [o.id, o]));
  const rootOf = (o) => { let cur = o; const seen = new Set([o.id]); while (cur?.meta?.copyLinkSource && byId.has(cur.meta.copyLinkSource) && !seen.has(cur.meta.copyLinkSource)) { cur = byId.get(cur.meta.copyLinkSource); seen.add(cur.id); } return cur; };
  const updates = new Map(); const deletes = new Set();
  const upd = (id, patch) => updates.set(id, { ...(updates.get(id) || {}), ...patch });
  const groupOf = (root) => root.linkedGroupId || `lg-${root.id}`;
  // A filler whose event is gone is what Duration Copies deletes when that day is shown; past days keep them. So do
  // the same, and take any dated copy made from such a filler with it.
  for (const o of all) if (o.meta?.spanOf && !byId.has(o.meta.spanOf)) deletes.add(o.id);
  for (const o of all) if (deletes.has(o.meta?.copyLinkSource) && o.meta?.datedWork) deletes.add(o.id);
  for (const o of all) {
    if (deletes.has(o.id)) continue;
    const src = byId.get(o.meta?.copyLinkSource);
    const filler = !!o.meta?.spanOf;
    if (!src && !filler) continue;
    const root = src ? rootOf(o) : null;
    if (!root || root.id === o.id) continue;
    // A dated copy made from a filler: the day's real dated copy of the original makes it a duplicate.
    if (o.meta?.datedWork && src?.meta?.spanOf) {
      const day = dayColOf(o.id);
      const real = all.some((x) => x.id !== o.id && x.meta?.datedWork && !byId.get(x.meta?.copyLinkSource)?.meta?.spanOf
        && rootOf(x).id === root.id && day && dayColOf(x.id) === day);
      if (real) { deletes.add(o.id); continue; }
    }
    if (o.meta.copyLinkSource !== root.id) upd(o.id, { "meta.copyLinkSource": root.id });
    if (filler || o.linkedGroupId) {
      const g = groupOf(root);
      if (!root.linkedGroupId) { upd(root.id, { linkedGroupId: g }); root.linkedGroupId = g; }
      if (o.linkedGroupId !== g) upd(o.id, { linkedGroupId: g });
      if (filler) for (const [fid, v] of Object.entries(root.fields || {})) {
        if (fid === timeSlotId || fid === dateId) continue;
        if (JSON.stringify(o.fields?.[fid] ?? null) !== JSON.stringify(v)) upd(o.id, { [`fields.${fid}`]: v });
      }
    }
  }
  for (const d of deletes) updates.delete(d);
  return { updates, deletes };
}

export async function up({ gridId, models, log, dryRun }) {
  const { Operation, Occurrence, Field } = models;
  const fields = await Field.find({ gridId }).lean();
  const one = (name, type) => { const f = fields.filter((x) => x.name === name && x.type === type); if (f.length !== 1) throw new Error(`expected one ${type} field "${name}", found ${f.length}`); return f[0].id; };
  const timeSlotId = fields.filter((f) => f.name === "Time Slot").length === 1 ? fields.find((f) => f.name === "Time Slot").id : (() => { throw new Error("Time Slot field not unique"); })();
  const dateId = one("Date", "date");
  const formatId = fields.find((f) => f.name === "Schedule Format")?.id;

  const ops = await Operation.find({ gridId }).lean();
  const opWrites = [];
  for (const op of ops) {
    const steps = JSON.parse(JSON.stringify(op.pipeline?.steps || []));
    const notes = op.name === "Schedule: Duration Copies" ? rewriteDurationCopies(steps, timeSlotId) : [];
    if (op.name === "Schedule: Duration Copies" && !notes.includes("tidy-up reads the filler's slot") && !JSON.stringify(op.pipeline).includes("$cSlot")) throw new Error("Duration Copies: tidy-up rule not found");
    const skips = addFillerSkips(steps);
    if (notes.length || skips) { opWrites.push({ op, steps }); log(`op "${op.name}": ${[...notes, skips ? `${skips} filler skip(s)` : ""].filter(Boolean).join(", ")}`); }
  }

  const all = await Occurrence.find({ gridId }, { id: 1, parentId: 1, fields: 1, meta: 1, linkedGroupId: 1, occurrences: 1 }).lean();
  const byId = new Map(all.map((o) => [o.id, o]));
  const parentOf = new Map(); for (const o of all) for (const c of o.occurrences || []) if (!parentOf.has(c)) parentOf.set(c, o.id);
  const dayColOf = (id) => { let cur = id; for (let i = 0; i < 12 && cur; i++) { const o = byId.get(cur); if (o?.fields?.[formatId]?.value === "day-col") return o.id; cur = o?.parentId && byId.has(o.parentId) ? o.parentId : parentOf.get(cur); } return null; };
  const { updates, deletes } = planCopyRelink(all, { timeSlotId, dateId, dayColOf });
  let rep = 0, grp = 0, val = 0; for (const p of updates.values()) { if (p["meta.copyLinkSource"]) rep++; if (p.linkedGroupId) grp++; if (Object.keys(p).some((k) => k.startsWith("fields."))) val++; }
  log(`copies re-pointed at the original ${rep} · placements joining the original's group ${grp} · fillers taking the group's values ${val} · deleted ${deletes.size} (dated copies of fillers the day already holds, fillers of deleted events)`);
  if (dryRun) return;
  for (const { op, steps } of opWrites) await Operation.updateOne({ gridId, _id: op._id }, { $set: { "pipeline.steps": steps, updatedAt: new Date() } });
  for (const [id, set] of updates) await Occurrence.updateOne({ gridId, id }, { $set: { ...set, updatedAt: new Date() } });
  if (deletes.size) {
    await Occurrence.deleteMany({ gridId, id: { $in: [...deletes] } });
    await Occurrence.updateMany({ gridId, occurrences: { $in: [...deletes] } }, { $pull: { occurrences: { $in: [...deletes] } } });
  }
}
