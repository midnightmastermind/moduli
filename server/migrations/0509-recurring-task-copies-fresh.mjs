// 0509 — a recurring task's copy for a day starts unticked and carries the task's own name.
//
// User, 2026-12-17: *"why some completed tasks are still in the todo section when the page gets built"* · *"in
// schedule"* · *"and right now its written as appointment"*; asked, picked "Keep recurring, fresh copy".
// `Schedule: Place Weekday Tasks` clones each task whose Weekday names the day into that day's Todo. The clone took
// EVERY source field, so after "Peer Support Group - Froedtert" was ticked on Oct 23 every Thursday's copy arrived
// Completed, Completed On Oct 23. And since 2026-10-21 a copy shares its source's module, so the task's name (on its
// occurrence) was lost and the copy read as its module, "Appointment" (fixed in the executor: the clone takes it).
//   · the op's APPLY_TEMPLATE step gets `omitFields: [Completed, Completed On]` (fields found by name and type);
//   · copies already made are repaired: a copy whose Completed On EQUALS its source's inherited the tick and loses
//     Completed + Completed On (a copy ticked on its own day has a different date and is left); a copy with no name
//     takes its source's.
// Idempotent.

export const id = "0509-recurring-task-copies-fresh";
export const describe = "Schedule: Place Weekday Tasks stops copying Completed / Completed On onto a recurring task's day copy (omitFields); copies that inherited the source's tick are unticked, and nameless copies take the task's name.";
export const touches = ["operations", "occurrences"];

const OP_NAME = "Schedule: Place Weekday Tasks";

/** The op's clone step: the APPLY_TEMPLATE whose template is the looped task. PURE. */
export function findCloneSteps(steps, out = []) {
  for (const s of steps || []) {
    if (s?.config?.type === "APPLY_TEMPLATE" && s.config.templateRef === "$task.id") out.push(s);
    findCloneSteps(s?.then, out); findCloneSteps(s?.else, out); findCloneSteps(s?.body, out);
  }
  return out;
}

/** What to write on each existing copy. PURE. */
export function planCopyRepairs({ sources, copies, completedId, completedOnId }) {
  const srcById = new Map(sources.map((s) => [s.id, s]));
  const plan = [];
  for (const c of copies) {
    const src = srcById.get(c.meta?.appliedFromTemplateId);
    if (!src) continue;
    const unset = [];
    const set = {};
    const srcOn = src.fields?.[completedOnId]?.value ?? null;
    const cOn = c.fields?.[completedOnId]?.value ?? null;
    if (srcOn && cOn === srcOn) unset.push(`fields.${completedId}`, `fields.${completedOnId}`);
    if (!c.label && src.label) set.label = src.label;
    if (unset.length || Object.keys(set).length) plan.push({ id: c.id, unset, set });
  }
  return plan;
}

export async function up({ gridId, models, log, dryRun }) {
  const { Operation, Occurrence, Field } = models;
  const fields = await Field.find({ gridId }).lean();
  const one = (name, type) => {
    const f = fields.filter((x) => x.name === name && x.type === type);
    if (f.length !== 1) throw new Error(`expected one ${type} field "${name}", found ${f.length}`);
    return f[0].id;
  };
  const completedId = one("Completed", "boolean");
  const completedOnId = one("Completed On", "date");
  const weekdayId = one("Weekday", "select");
  const dateId = one("Date", "date");

  const op = await Operation.findOne({ gridId, name: OP_NAME }).lean();
  if (!op) throw new Error(`no operation "${OP_NAME}"`);
  const steps = JSON.parse(JSON.stringify(op.pipeline?.steps || []));
  const clones = findCloneSteps(steps);
  if (clones.length !== 1) throw new Error(`expected 1 APPLY_TEMPLATE of $task.id, found ${clones.length}`);
  const want = [completedId, completedOnId];
  const had = clones[0].config.omitFields || [];
  const opChanges = want.some((x) => !had.includes(x));
  clones[0].config.omitFields = [...new Set([...had, ...want])];
  log(`op: omitFields ${opChanges ? "set" : "already set"} → Completed, Completed On`);

  // The tasks the op places: a Weekday and no Date (its own rule), not a feed copy.
  const sources = (await Occurrence.find({ gridId, [`fields.${weekdayId}.value`]: { $nin: [null, "", []] } }, { id: 1, label: 1, fields: 1, meta: 1 }).lean())
    .filter((o) => !o.fields?.[dateId]?.value && !o.meta?.feedSourceId && !o.meta?.appliedFromTemplateId);
  const copies = await Occurrence.find({ gridId, "meta.appliedFromTemplateId": { $in: sources.map((s) => s.id) } }, { id: 1, label: 1, fields: 1, meta: 1 }).lean();
  const plan = planCopyRepairs({ sources, copies, completedId, completedOnId });
  log(`recurring tasks ${sources.length} · their copies ${copies.length} · unticked ${plan.filter((p) => p.unset.length).length} · named ${plan.filter((p) => p.set.label).length}`);
  for (const p of plan) log(`  ${p.id}${p.unset.length ? " untick" : ""}${p.set.label ? ` name "${p.set.label}"` : ""}`);
  if (dryRun) return;
  if (opChanges) await Operation.updateOne({ gridId, _id: op._id }, { $set: { "pipeline.steps": steps, updatedAt: new Date() } });
  for (const p of plan) {
    const upd = { $set: { ...p.set, updatedAt: new Date() } };
    if (p.unset.length) upd.$unset = Object.fromEntries(p.unset.map((k) => [k, ""]));
    await Occurrence.updateOne({ gridId, id: p.id }, upd);
  }
}
