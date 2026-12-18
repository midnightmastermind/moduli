// helpers/operationActions.js
// ============================================================
// Pure action helpers used by operationExecutor.js.
//
// Four CRUD verbs route every data write in the engine:
//   FIND    — locate items by predicate, store result in $vars
//   CREATE  — mint a template (idempotent on label) and an instance
//   UPDATE  — patch one piece of state at a path; routes through applyUpdate
//   DELETE  — remove an item
//
// Flow primitives (INIT_VAR, SET_VAR, ADD_TO_VAR, INCREMENT_VAR,
// DECREMENT_VAR, MULTIPLY_VAR, DIV_VAR, SUBTRACT_FROM_VAR, PUSH_TO_VAR)
// remain — they are read-modify-write math sugar on $vars, not CRUD.
//
// $item always refers to the current loop item / trigger payload.
// $allItems holds every item the operation can search; $allTemplates
// holds the template-level records (was $allModules).
//
// See plan: docs/superpowers/plans/2026-04-27-unified-operation-verbs.md
//
// Exports: resolveExpr, evalRule, evalGroup,
//          extractFieldValuesFiltered, executeActionItem
// ============================================================

import { urlsFrom } from "./openUrls";
import { carriedBody } from "./carriedBody.js";
import { carriedPlacementMeta } from "./instanceLayout.js";
import { appendDocEmbed, docEmbedNode, isDocParent } from "./docEmbedAppend.js";
import { matchesPattern } from "../../../server/utils/matchesPattern.js";
import { applyAggregation, extractFieldValues } from "./CalculationHelpers";
import { applyUpdate, substituteTextmapTokens } from "./applyUpdate";
import { slotsCovered, timeRangeLabel } from "./slotSpan";
import { isDueOn } from "./dueSpan";
import { whenOnDay, whenTimesOnDay, slotLabelFor, slotOfMoment } from "./when.js";
import { resolveOptions } from "./optionsResolver";
import { toast } from "../state/notificationStore";
import { startAlarmRing } from "../state/alarmRingStore";
import { sessionHeaders } from "./authStorage";
import { resolveFileRef } from "./fileRef";
import { filesOf } from "./occurrenceMedia";

/** A path on THIS site: "/api/…", not "//host/…" and not "https://…". */
export function isSameSiteUrl(url) {
  return typeof url === "string" && url.startsWith("/") && !url.startsWith("//");
}

// ============================================================
// FILTERED VALUE EXTRACTION
// ============================================================
// Extends extractFieldValues with scope and timeFilter support.

export function extractFieldValuesFiltered(occurrences, fieldId, opts = {}) {
  const { flowFilter = "any", scope, timeFilter, state = {}, activeDate: activeDateStr } = opts;

  // No time filtering — just extract with flow filter
  if (!timeFilter || timeFilter === "all" || timeFilter === "inherit") {
    return extractFieldValues(occurrences, fieldId, { flowFilter });
  }

  // Build date field IDs for parent-chain walk
  const fieldsById = state.fieldsById || {};
  const occurrencesById = state.occurrencesById || {};
  const dateFieldIds = Object.values(fieldsById)
    .filter(f => f.type === "date")
    .map(f => f.id);

  // Reference date: use activeDate from filter nav, fall back to today
  const refDate = activeDateStr ? new Date(activeDateStr + "T00:00:00") : new Date();

  // Walk up parent chain to find a date field value (same logic as gatherLoopItems)
  const findDateValue = (occ) => {
    let cur = occ;
    for (let depth = 0; depth < 4 && cur; depth++) {
      for (const dfId of dateFieldIds) {
        const fv = cur.fields?.[dfId];
        const val = fv?.value !== undefined ? fv.value : fv;
        if (val) return val;
      }
      cur = cur.parentId ? occurrencesById[cur.parentId] : null;
    }
    return null;
  };

  const filtered = occurrences.filter(occ => {
    const dateVal = findDateValue(occ);
    // No date at all → treat as persistent (matches any time filter)
    if (!dateVal) return true;
    const d = new Date(dateVal);
    if (timeFilter === "daily") return d.toDateString() === refDate.toDateString();
    if (timeFilter === "weekly") {
      const weekStart = new Date(refDate);
      weekStart.setDate(refDate.getDate() - refDate.getDay());
      weekStart.setHours(0, 0, 0, 0);
      const weekEnd = new Date(weekStart);
      weekEnd.setDate(weekStart.getDate() + 7);
      return d >= weekStart && d < weekEnd;
    }
    if (timeFilter === "monthly") return d.getMonth() === refDate.getMonth() && d.getFullYear() === refDate.getFullYear();
    if (timeFilter === "yearly") return d.getFullYear() === refDate.getFullYear();
    return true;
  });

  return extractFieldValues(filtered, fieldId, { flowFilter });
}

// ============================================================
// EXPRESSION RESOLVER
// ============================================================

/**
 * Resolve an expression string against $vars map.
 * Expression formats:
 *   "$varName.fieldId"           — look up variable's field value
 *   "literal:value"              — use literal value
 *   "occ:$exprOrId.fieldId.value" — look up occurrence by ID, get field value
 *   "occ:$exprOrId.fieldId.flow"  — look up occurrence by ID, get field flow
 *   "field:fieldId.value"        — get field value across all occurrences (first match)
 *   "field:fieldId.flow"         — get field flow across all occurrences (first match)
 *   (anything else)              — treat as literal
 */
// A `YYYY-MM-DD` field value read with `new Date()` is UTC midnight, which is
// the PREVIOUS day in every US timezone. Both `weekday:` and `dateLong:` parse
// it as LOCAL midnight instead, from this one place so they cannot drift.
function parseLocalDate(value) {
  if (value == null || value === "") return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    const [y, m, day] = value.slice(0, 10).split("-").map(Number);
    return new Date(y, m - 1, day);
  }
  return new Date(value);
}

// Walk arbitrary depth: "$item.fields.water.value" → $vars["$item"]["fields"]["water"]["value"]
// Extracted so the first-character fast path in `resolveExpr` and its ordinary
// tail share ONE copy of the walk rather than drifting apart.
const _pathParts = new Map();
function partsOf(expr) {
  let p = _pathParts.get(expr);
  if (p === undefined) {
    // Expression strings come from STORED pipelines, so the distinct set is
    // small and fixed — but `${}` substitution can mint new ones at run time,
    // so the cache is bounded rather than unbounded.
    if (_pathParts.size > 5000) _pathParts.clear();
    p = expr.slice(1).split(".");
    _pathParts.set(expr, p);
  }
  return p;
}
function walkVarPath(expr, $vars) {
  const parts = partsOf(expr);
  let cur = $vars[`$${parts[0]}`];
  if (cur == null) return null;
  for (let i = 1; i < parts.length; i++) {
    if (cur == null) return null;
    cur = cur[parts[i]];
  }
  return cur ?? null;
}

export function resolveExpr(expr, $vars) {
  if (expr == null) return null;
  // Value Builder reference sentinel: { __ref: "$path" } — resolve as the
  // wrapped path. Lets authors store a picker-driven reference in a
  // structured editor (JsonStructureEditor.jsx ReferenceInput) and have
  // the runtime evaluate it like any other $path. Empty __ref → null.
  if (typeof expr === "object" && !Array.isArray(expr) && expr !== null
      && Object.prototype.hasOwnProperty.call(expr, "__ref")) {
    return expr.__ref ? resolveExpr(expr.__ref, $vars) : null;
  }
  // Non-string values (numbers, booleans) are literals — return as-is
  if (typeof expr !== "string") return expr;
  if (expr === "") return null;

  // ── DISPATCH ON THE FIRST CHARACTER ──────────────────────────────────────
  // This is the hot path of the whole pipeline language. A source-mapped CPU
  // profile of the prod load sweep put `resolveExpr` at **598ms of self time,
  // the largest app frame in the profile** — roughly a quarter of the ~2,270ms
  // sweep — because every call ran eight `startsWith` probes and an `includes`
  // before reaching the shape it actually was.
  //
  // The mix, counted across poms grid's own enabled pipelines (9,991 strings):
  //     7,018  plain literal      <- fell through EVERY check to `return expr`
  //     2,869  $path
  //        44  literal:  ·  34  ${}  ·  26  json:
  //
  // So the two shapes that are 99% of the traffic were the two paying the most.
  // Both are identifiable from the first character plus one scan, and NONE of
  // the prefixed forms begins with "$". Pure reordering — every branch below is
  // reachable on exactly the inputs it was before.
  const c0 = expr.charCodeAt(0);
  if (c0 === 36 /* "$" */) {
    // Interpolation is checked FIRST below and must stay first: a string like
    // `"$allItemsById.${$childId}"` is an interpolation, not a path.
    if (expr.indexOf("${") < 0) return walkVarPath(expr, $vars);
  } else if (expr.indexOf(":") < 0 && expr.indexOf("${") < 0) {
    // Every prefixed form carries a colon and every interpolation carries "${",
    // so a string with neither cannot be anything but a literal.
    return expr;
  }
  if (expr.startsWith("literal:")) {
    const raw = expr.slice(8);
    // Coerce well-known scalar literals so UPDATE on boolean/number
    // fields round-trips correctly through the editor (literal:false → false).
    if (raw === "true") return true;
    if (raw === "false") return false;
    if (raw === "null") return null;
    if (raw !== "" && !isNaN(Number(raw)) && /^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
    return raw;
  }

  // json:[...] / json:{...} — literal JSON value, what ExprOrPath's structured
  // and array modes write. `$var` LEAVES resolve (an unresolvable one stays as
  // written); every other leaf stays literal, so a hand-written list keeps "7"
  // a string. Before 2026-09-28 nothing resolved, so an object with variable
  // members — 39 of 40 live object values, all seed-written — could not be
  // authored in the UI; 0 of 89 live json: payloads held a `$` string.
  if (expr.startsWith("json:")) {
    let parsed;
    try { parsed = JSON.parse(expr.slice(5)); } catch { return null; }
    const varLeaves = (v) => {
      // A leaf whose ROOT variable exists is a reference: a missing member is an
      // empty value, as deepResolveExpr (an object value) already treats it. Only a
      // leaf naming no variable at all stays as written ("$5", a literal). Kept as
      // its own text, a Movie History row stored "$item.fields.<Time Slot>.value"
      // for a Watch with no slot (2026-10-03).
      if (typeof v === "string") { if (!v.startsWith("$")) return v; const r = resolveExpr(v, $vars); if (r !== undefined && r !== null) return r; const root = v.match(/^\$[A-Za-z_][A-Za-z0-9_]*/)?.[0]; return root && root in $vars ? null : v; }
      if (Array.isArray(v)) return v.map(varLeaves);
      if (v && typeof v === "object") { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = varLeaves(x); return o; }
      return v;
    };
    return varLeaves(parsed);
  }

  // occ:$trigger.occurrenceId.fieldId.value
  // occ:someOccId.fieldId.flow
  if (expr.startsWith("occ:")) {
    const rest = expr.slice(4); // e.g. "$trigger.occurrenceId.fieldId.value"
    const parts = rest.split(".");
    // parts[0] could be "$trigger" and parts[1] "occurrenceId" OR a literal ID
    let occId;
    let startIdx;
    if (parts[0].startsWith("$")) {
      // Resolve the occ ID from a $var reference (potentially 2 parts like "$trigger.occurrenceId")
      const innerExpr = `${parts[0]}.${parts[1]}`;
      occId = resolveExpr(innerExpr, $vars);
      startIdx = 2;
    } else {
      occId = parts[0]; // literal occurrence ID
      startIdx = 1;
    }
    if (!occId) return null;
    const fieldId = parts[startIdx];
    const prop = parts[startIdx + 1] || "value";
    if (!fieldId) return null;
    const occurrencesById = $vars["_occurrencesById"] || {};
    const occ = occurrencesById[occId];
    const fv = occ?.fields?.[fieldId];
    if (fv === undefined || fv === null) return null;
    if (prop === "flow") return fv.flow ?? null;
    return fv.value !== undefined ? fv.value : fv;
  }

  // field:fieldId.value or field:fieldId.flow — search all occurrences
  if (expr.startsWith("field:")) {
    const rest = expr.slice(6);
    const [fieldId, prop = "value"] = rest.split(".");
    if (!fieldId) return null;
    const occurrencesById = $vars["_occurrencesById"] || {};
    for (const occ of Object.values(occurrencesById)) {
      const fv = occ?.fields?.[fieldId];
      if (fv !== undefined && fv !== null) {
        if (prop === "flow") return fv.flow ?? null;
        return fv.value !== undefined ? fv.value : fv;
      }
    }
    return null;
  }

  // daysUntil:expr — days from today to a date value (positive = future, negative = overdue)
  if (expr.startsWith("daysUntil:")) {
    const dateVal = resolveExpr(expr.slice(10), $vars);
    if (!dateVal) return null;
    const d = new Date(dateVal);
    if (isNaN(d.getTime())) return null;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    d.setHours(0, 0, 0, 0);
    return Math.round((d - today) / 86400000);
  }

  // weekday:expr — the day of the week a date falls on, "Monday".."Sunday".
  //
  // `dateLong:` below computes exactly this and then buries it inside a label,
  // so until now a pipeline could not ASK what day of the week a date was. The
  // weekday templates need it: a day column resolves its template by matching
  // this against the template's own `Weekday` field.
  //
  // THE ALTERNATIVE WAS PARSING "Thursday" OUT OF THE COLUMN'S LABEL, which is
  // the trap the 2026-07-26 de-schedule sweep deleted the label-prefix sniffing
  // for — a label is one rename away from wrong, and this one is minted from a
  // format string a user can change. (Naming that removed constant here, even in
  // a comment, trips `noDomainKnowledge`, which greps source TEXT — as it should:
  // it cannot tell a comment from the code that would reintroduce it.)
  //
  // The local-midnight parse is shared with `dateLong:` for the same reason it
  // exists there: `new Date("2026-08-20")` is UTC midnight, which is the
  // PREVIOUS DAY in every US timezone — an off-by-one that would put every
  // Monday's template on Sunday.
  if (expr.startsWith("weekday:")) {
    const dateVal = resolveExpr(expr.slice(8), $vars);
    if (dateVal == null || dateVal === "") return "";
    const d = parseLocalDate(dateVal);
    if (!d || isNaN(d.getTime())) return "";
    return d.toLocaleDateString("en-US", { weekday: "long" });
  }

  // dateLong:expr — formats a date expression as "Sunday, May 24th, 2026"
  // (YYYY-MM-DD strings parsed as LOCAL midnight to avoid timezone drift).
  if (expr.startsWith("dateLong:")) {
    const dateVal = resolveExpr(expr.slice(9), $vars);
    if (dateVal == null || dateVal === "") return "";
    const d = parseLocalDate(dateVal);
    if (!d || isNaN(d.getTime())) return String(dateVal);
    const weekday = d.toLocaleDateString("en-US", { weekday: "long" });
    const month = d.toLocaleDateString("en-US", { month: "long" });
    const dayNum = d.getDate();
    const j = dayNum % 10, k = dayNum % 100;
    const suffix = (k >= 11 && k <= 13) ? "th" : j === 1 ? "st" : j === 2 ? "nd" : j === 3 ? "rd" : "th";
    return `${weekday}, ${month} ${dayNum}${suffix}, ${d.getFullYear()}`;
  }

  // Template string interpolation: "daypage ${$today}" → "daypage 2026-03-22"
  // Detect ${...} patterns and replace each with resolved inner expression.
  // If the substituted result is itself a path expression ($var.x.y), recurse
  // so callers like `"$allItemsById.${$childId}"` resolve to the actual
  // occurrence object instead of stopping at the substituted string.
  if (expr.includes("${")) {
    const substituted = expr.replace(/\$\{([^}]+)\}/g, (_, inner) => {
      const resolved = resolveExpr(inner.trim(), $vars);
      return resolved != null ? String(resolved) : "";
    });
    if (substituted.startsWith("$")) return resolveExpr(substituted, $vars);
    return substituted;
  }

  if (expr.startsWith("$")) return walkVarPath(expr, $vars);

  return expr; // literal
}

// Recursively resolve every string leaf of an object/array through
// resolveExpr, leaving structure (and non-string scalars) intact. Used by
// the UPDATE action so an object-shaped value — e.g. a TipTap embed-cell
// doc `{ type:"doc", content:[{ type:"moduleEmbed", attrs:{ occurrenceId:
// "$c0" } }] }` — gets its `$var` leaves substituted. Literal strings pass
// through unchanged (resolveExpr returns non-`$`/non-prefixed strings as-is),
// so node `type`/`text` values are preserved.
/**
 * Stamp `_ancestors` onto freshly-cloned occurrence stubs.
 *
 * WHY THIS EXISTS. `CREATE` and `COPY_LINK` each walk the parent chain for the
 * item they mint, because without it a same-pipeline
 * `FIND … _ancestors HAS_ANCESTOR <someId>` is blind to what was just created
 * (the 2026-05-05 fix, with its reason written at the CREATE site). The CLONE
 * paths — APPLY_TEMPLATE and clone-subtree — publish their stubs into
 * `$allItems` and the role slices WITHOUT that walk, so every cloned node
 * carried an undefined `_ancestors` and any ancestor-scoped FIND over the
 * clones silently matched nothing.
 *
 * That is not hypothetical: `Day Page: Build` clones a day column and then
 * looks up the question container inside it by
 * `_ancestors HAS_ANCESTOR $colId` + identitySignature. The FIND bound null,
 * its own `$dqId IS_NOT_EMPTY` guard swallowed it, and the day's question was
 * never filled on the pass that built the column.
 *
 * A CHILD MAY BE STUBBED BEFORE ITS PARENT (the clone walk is depth-first,
 * leaves first), so this cannot be done inline during the walk — a child's
 * chain runs THROUGH a parent that does not exist yet. Resolving here, against
 * a map of the stubs PLUS the existing world, is what lets a deep clone reach
 * past the new subtree into the real tree above it.
 *
 * Stubs are mutated IN PLACE deliberately: they were published into `$vars` by
 * reference, so the collections see the enrichment without being rebuilt — the
 * same reasoning `patchAllItemsCache` records for the read-model entry.
 */
/**
 * List `childId` under `parentId` in BOTH in-pipeline overlays, idempotently.
 *
 * WHY BOTH, AND WHY THIS EXISTS AT ALL. The executor carries two views of the
 * world and different emitters patch different ones: `context.occurrencesById`
 * (the live-store overlay a merge reads its target through) and
 * `$vars.$allOccurrences` + the role slices (what a FIND iterates). The clone
 * path published its new stub into the SECOND and told neither about the
 * PARENT — so a parent's `occurrences[]` never grew during a pipeline, and any
 * write computed from it was a snapshot from before the first create.
 *
 * That is the `Schedule: Place Weekday` defect, measured 2026-08-22. Two
 * template layers claim Friday and both target 7:00am. Layer one clones Run and
 * Stretch into the slot; layer two adopts an unlisted meal and RE-LISTS it with
 * a whole-array write built from the stale list:
 *
 *     [0] CREATE_ITEM Run     parent=7:00am
 *     [1] CREATE_ITEM Stretch parent=7:00am
 *     [2] UPDATE_OCCURRENCE   7:00am occurrences=[meal]     <- both discarded
 *
 * Fixing it where the array is BUILT rather than where it is written is what
 * makes every other consumer of that list correct too — including the merge's
 * own signature scan, which can now see a sibling created earlier in the same
 * pipeline instead of cloning a second copy of it.
 *
 * `occurrencesById` WINS when a parent is in both, which is the precedence the
 * merge's own `parentOcc` lookup already uses — the two must not disagree about
 * which copy is current.
 *
 * Returns the resulting child list, or null when the parent is in NEITHER
 * overlay. That null is not a failure: a clone's own freshly-minted parent is
 * created carrying its children inline (`instance.occurrences`), so there is no
 * list to grow.
 */
/**
 * The ONE occurrence id a write step may target.
 *
 * `FIND` binds an ARRAY when its predicate matches several records — its
 * documented contract ("returns the bare item when there's exactly one match,
 * the full array when there are multiple") — so any step that writes to a
 * single occurrence can be handed one. `SET_FIELD_VALUE` has refused that
 * since it was written; ADD_CHILD and REMOVE_CHILD did not, and an array
 * reached the socket as `update_occurrence { id: [ ... ] }`, which Mongoose
 * rejects with `Cast to string failed ... (type Array) at path "id"`. Measured
 * on prod 2026-09-28: 14 such writes from one date step, every one of them
 * silent in the app and visible only in the server's error log, while the
 * effect log reported the step as applied.
 *
 * Refusing is what SET_FIELD_VALUE already chose, and it is the honest answer:
 * which of the matches the author meant is not knowable here. Naming the action
 * and the count in the message is what turns a server-side CastError into
 * something the person building the operation can read.
 */
/** The module keys that decide how a module LOOKS, copied onto a clone of it. */
export const CLONE_STYLE_KEYS = ["styleMode", "ownStyle", "childInstanceStyle", "childContainerStyle"];
export function styleKeysOf(mod) {
  const out = {};
  for (const k of CLONE_STYLE_KEYS) if (mod?.[k] != null) out[k] = mod[k];
  return out;
}

export function singleOccurrenceId(value, action, expr) {
  if (Array.isArray(value)) {
    throw new Error(`${action}: ${expr} matched ${value.length} records — bind one`);
  }
  return value && typeof value === "object" ? value.id : value;
}

export function listChildInOverlays(parentId, childId, occurrencesById, $vars) {
  if (!parentId || !childId) return null;
  const fromMap = occurrencesById && occurrencesById[parentId];
  const fromVars = Array.isArray($vars?.$allOccurrences)
    ? $vars.$allOccurrences.find((o) => o && o.id === parentId)
    : null;
  const parent = fromMap || fromVars;
  if (!parent) return null;

  const existing = Array.isArray(parent.occurrences) ? parent.occurrences : [];
  if (existing.includes(childId)) return existing;
  const next = [...existing, childId];

  if (fromMap) occurrencesById[parentId] = { ...fromMap, occurrences: next };
  if (fromVars) {
    const patched = { ...fromVars, occurrences: next };
    for (const key of ["$allOccurrences", "$allItems", "$allContainers", "$allPages", "$allPanels", "$allInstances"]) {
      if (Array.isArray($vars[key])) {
        $vars[key] = $vars[key].map((o) => (o && o.id === parentId ? patched : o));
      }
    }
  }
  return next;
}

export function stampCloneAncestors(stubs, occurrencesById) {
  if (!Array.isArray(stubs) || !stubs.length) return;
  const stubById = new Map(stubs.map((st) => [st.id, st]));
  const memo = new Map();

  const chainFor = (id, seen) => {
    if (memo.has(id)) return memo.get(id);
    if (seen.has(id) || seen.size > 64) return [];   // cycle / runaway depth
    seen.add(id);
    const occ = stubById.get(id) || occurrencesById?.[id];
    const parentId = occ?.parentId;
    // A parent naming nothing we can see ends the chain rather than throwing —
    // a clone rooted at a folder is the normal case, not an error.
    const out = parentId ? [parentId, ...chainFor(parentId, seen)] : [];
    memo.set(id, out);
    return out;
  };

  for (const st of stubs) {
    if (!st?.id) continue;
    st._ancestors = chainFor(st.id, new Set());
  }
}

export function deepResolveExpr(value, $vars) {
  if (typeof value === "string") return resolveExpr(value, $vars);
  if (Array.isArray(value)) return value.map(v => deepResolveExpr(v, $vars));
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = deepResolveExpr(v, $vars);
    return out;
  }
  return value; // number / boolean / null / undefined — literal
}

// ============================================================
// CONDITION EVALUATORS
// ============================================================

/**
 * Evaluate a single condition rule.
 */
// Exact-member array membership — the one semantic shared by ARRAY_INCLUDES /
// HAS_ANCESTOR and the array-aware CONTAINS branches.
const arrayIncludes = (arr, val) => arr.some(a => String(a) === String(val));

// Roles that carry NO sub-type, so minting one must not invent a kind for them
// (2026-07-29 kind removal). Everything else keeps the historical "doc" default.
const KINDLESS_CREATE_ROLES = new Set(["instance", "panel"]);

/**
 * The kind a newly minted module should carry — THE one rule, for every path
 * that mints one.
 *
 * It lived only in the CREATE action until 2026-08-11, when a census found 232
 * `instance/doc` modules on the live grid whose TEMPLATES were clean. The clone
 * path copies `kind` faithfully (`kind: srcMod.kind`), so a kindless template
 * emitted `kind: undefined` — and the effect APPLIER in bindSocketToStore had
 * its OWN independent `|| "doc"` default that turned it into a kind. Two
 * copies of one decision, one of them fixed; exporting it is what stops a
 * third from drifting.
 *
 * An explicit kind always wins, so an emitter that means `kind:"inline"` keeps
 * it. Returns null when the role has no sub-types — callers should OMIT the
 * key rather than store null.
 */
export function kindForNewModule(role, kind) {
  if (kind) return kind;
  return KINDLESS_CREATE_ROLES.has(role) ? null : "doc";
}

// ---------------------------------------------------------------------------
// dayKeyOf — a calendar day as "YYYY-MM-DD", the app's LOCAL-day semantics.
//
// `new Date("2026-08-21")` is UTC midnight, which anywhere west of UTC is the
// PREVIOUS local evening. So the obvious `new Date(v) < todayMidnight` reads
// TODAY'S OWN date as already past — silently, and only outside UTC.
//
// `DATE_BEFORE` was written against exactly this and compares day-keys
// lexically instead. `DATE_BEFORE_TODAY` / `DATE_IS_TODAY` / `DATE_AFTER_TODAY`
// were three neighbouring `case`s that never got the treatment; this is the
// shared helper they now all read, so the four cannot drift again.
//
// A bare date is taken verbatim (never re-parsed, which is where the shift gets
// in); anything else goes through Date and is read in the LOCAL zone.
// Unparseable → null, and every caller treats null as "no answer", never as
// "long ago".
const dayKeyOf = (v) => {
  if (v == null || v === "") return null;
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  const d = new Date(v);
  if (isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const todayKey = () => dayKeyOf(new Date());

export function evalRule(rule, $vars) {
  const { left, comparator, right } = rule;
  const leftVal = resolveExpr(left, $vars);

  // Empty checks are array-aware: an empty array (a tags-style multi-value
  // field with nothing picked) counts as empty, so IS_NOT_EMPTY doubles as
  // "this occurrence HAS this field with at least one value" — the field-check
  // form feed conditions use.
  const isEmptyVal = leftVal === null || leftVal === undefined || leftVal === ""
    || (Array.isArray(leftVal) && leftVal.length === 0);
  if (comparator === "IS_EMPTY")     return isEmptyVal;
  if (comparator === "IS_NOT_EMPTY") return !isEmptyVal;

  const rightVal = resolveExpr(right, $vars) ?? right;

  switch (comparator) {
    case "IS":               return String(leftVal) === String(rightVal);
    case "IS_NOT":           return String(leftVal) !== String(rightVal);
    // Numeric comparators. The `_THAN` aliases match the natural-language
    // phrasing seed authors reach for ("$count GREATER_THAN 0") — without
    // them, a hand-typed predicate silently falls through to the default
    // `return false`, making a guard's whole AND branch dead code. Aliased
    // here so authoring stays forgiving on either name.
    case "GREATER":
    case "GREATER_THAN":             return Number(leftVal) > Number(rightVal);
    case "LESS":
    case "LESS_THAN":                return Number(leftVal) < Number(rightVal);
    case "GREATER_OR_EQUAL":
    case "GREATER_THAN_OR_EQUAL":    return Number(leftVal) >= Number(rightVal);
    case "LESS_OR_EQUAL":
    case "LESS_THAN_OR_EQUAL":       return Number(leftVal) <= Number(rightVal);
    // CONTAINS is array-aware: an array left (tags-style multi-value field)
    // matches by EXACT member equality (same semantic as ARRAY_INCLUDES) — a
    // stringified-substring test over a joined array gives false positives
    // ("art" would match ["smart"]). Strings keep substring semantics.
    case "CONTAINS":
      return Array.isArray(leftVal)
        ? arrayIncludes(leftVal, rightVal)
        : String(leftVal).includes(String(rightVal));
    case "NOT_CONTAINS":
      return Array.isArray(leftVal)
        ? !arrayIncludes(leftVal, rightVal)
        : !String(leftVal).includes(String(rightVal));
    // A regular expression: `/source/flags`, or plain text as a case-insensitive source
    // (server/utils/matchesPattern — the server executor shares it). An invalid pattern
    // matches nothing.
    case "MATCHES":     return matchesPattern(leftVal, rightVal);
    case "NOT_MATCHES": return !matchesPattern(leftVal, rightVal);
    // Time-of-day comparators — generic, domain-agnostic. Parse BOTH 12h
    // ("9:00am", "9am", "12:30 PM") and 24h ("14:30", "09:00") forms, plus the
    // time portion of an ISO datetime, to minutes-since-midnight, then compare.
    // Either side unparseable → false (a time comparison against a non-time
    // never matches). Lets a pipeline ask "is this time-of-day field before
    // $currentTime?" without baking any time math into the seed.
    case "TIME_BEFORE":
    case "TIME_AFTER": {
      const toMin = (v) => {
        if (v == null) return null;
        const s = String(v).trim().toLowerCase();
        if (!s) return null;
        const m12 = s.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/);
        if (m12) {
          let h = parseInt(m12[1], 10);
          const min = m12[2] ? parseInt(m12[2], 10) : 0;
          if (h === 12) h = 0;
          if (m12[3] === "pm") h += 12;
          return (h > 23 || min > 59) ? null : h * 60 + min;
        }
        const m24 = s.match(/^(\d{1,2}):(\d{2})$/);
        if (m24) {
          const h = parseInt(m24[1], 10);
          const min = parseInt(m24[2], 10);
          return (h > 23 || min > 59) ? null : h * 60 + min;
        }
        if (/^\d{4}-\d{2}-\d{2}t/.test(s)) {
          const d = new Date(v);
          if (!isNaN(d.getTime())) return d.getHours() * 60 + d.getMinutes();
        }
        return null;
      };
      const lm = toMin(leftVal);
      const rm = toMin(rightVal);
      if (lm == null || rm == null) return false;
      return comparator === "TIME_BEFORE" ? lm < rm : lm > rm;
    }
    // Calendar-day before/after — compares by day-key only (time of day
    // ignored). Either side null/""/unparseable → false. Lexical day-key
    // compare is correct date ordering; the regex slice avoids the timezone
    // shift `new Date("2026-06-03T..Z")` would introduce on a bare date.
    case "DATE_BEFORE":
    case "DATE_AFTER": {
      if (leftVal == null || leftVal === "" || rightVal == null || rightVal === "") return false;
      const dayKey = (v) => {
        if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
        const d = new Date(v);
        if (isNaN(d.getTime())) return null;
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      };
      const lk = dayKey(leftVal);
      const rk = dayKey(rightVal);
      if (lk == null || rk == null) return false;
      return comparator === "DATE_BEFORE" ? lk < rk : lk > rk;
    }
    // A date-time more than N minutes in the past (right = N). Empty or unparseable left -> false;
    // a bare date counts as its local midnight. For a mark that must expire when the run that
    // wrote it never finished (Day Page: Add Reading).
    case "OLDER_THAN_MINUTES": {
      if (leftVal == null || leftVal === "") return false;
      const mins = Number(rightVal);
      if (!Number.isFinite(mins)) return false;
      const t = typeof leftVal === "string" && /^\d{4}-\d{2}-\d{2}$/.test(leftVal)
        ? parseLocalDate(leftVal)?.getTime()
        : new Date(leftVal).getTime();
      if (!Number.isFinite(t)) return false;
      return Date.now() - t > mins * 60000;
    }
    // Same words, ignoring case, accents, punctuation and spacing — how a
    // person's name is "the same". Twin of the server executor's SAME_TEXT.
    case "SAME_TEXT": {
      const fold = (v) => String(v ?? "").normalize("NFKC").normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      const a = fold(leftVal);
      return !!a && a === fold(rightVal);
    }
    // Array comparators — left resolves to an array (e.g. $item._ancestors)
    case "HAS_ANCESTOR":
    case "ARRAY_INCLUDES":
      return arrayIncludes(Array.isArray(leftVal) ? leftVal : [], rightVal);
    case "NOT_HAS_ANCESTOR":
    case "ARRAY_NOT_INCLUDES":
      return !arrayIncludes(Array.isArray(leftVal) ? leftVal : [], rightVal);
    // Two lists (or a list and one value) with at least one member in common — "the episode's Series is one
    // of the shows picked on this row". Either side may be a single value. An empty side shares nothing.
    case "SHARES_ANY": {
      const as = (v) => (Array.isArray(v) ? v : (v == null || v === "" ? [] : [v])).map(String);
      const r = new Set(as(rightVal));
      return as(leftVal).some((a) => r.has(a));
    }
    // Date comparators — leftVal is a date field value (ISO string or Date)
    case "DATE_EQUALS":
    // A WHEN value (a date + time, or a repeat — helpers/when.js) that falls on the day on the right.
    case "WHEN_ON_DAY":
      return whenOnDay(leftVal, rightVal);
    case "SAME_DAY": {
      // Right null/"" = wildcard ("no filter set" → match everything).
      // Left null = occurrence has no date → doesn't match a concrete filter.
      // Normalizes both sides to YYYY-MM-DD so "2026-04-16T17:00:00.000Z" matches "2026-04-16".
      if (rightVal == null || rightVal === "") return true;
      if (leftVal == null || leftVal === "") return false;
      const lk = sameDayKey(leftVal);
      const rk = sameDayKey(rightVal);
      return lk != null && lk === rk;
    }
    case "SAME_WEEK": {
      // Same ISO week (Mon-Sun). Right null/"" = wildcard; left null = no match.
      if (rightVal == null || rightVal === "") return true;
      if (leftVal == null || leftVal === "") return false;
      const da = parseLocalDate(leftVal); const db = parseLocalDate(rightVal);   // a date-only value is a LOCAL day
      if (!da || !db || isNaN(da.getTime()) || isNaN(db.getTime())) return false;
      const weekStart = (d) => {
        const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
        const dow = x.getDay(); // 0=Sun..6=Sat
        const offset = dow === 0 ? -6 : 1 - dow; // shift to Monday
        x.setDate(x.getDate() + offset);
        return x.getTime();
      };
      return weekStart(da) === weekStart(db);
    }
    case "SAME_MONTH": {
      if (rightVal == null || rightVal === "") return true;
      if (leftVal == null || leftVal === "") return false;
      const da = parseLocalDate(leftVal); const db = parseLocalDate(rightVal);   // a date-only value is a LOCAL day
      if (!da || !db || isNaN(da.getTime()) || isNaN(db.getTime())) return false;
      return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth();
    }
    case "SAME_YEAR": {
      if (rightVal == null || rightVal === "") return true;
      if (leftVal == null || leftVal === "") return false;
      const da = parseLocalDate(leftVal); const db = parseLocalDate(rightVal);   // a date-only value is a LOCAL day
      if (!da || !db || isNaN(da.getTime()) || isNaN(db.getTime())) return false;
      return da.getFullYear() === db.getFullYear();
    }
    // ── DATE_ON_OR_BEFORE_PERIOD — the cut-off twin of DATE_IN_PERIOD ──────
    //
    // User, 2026-09-08: *"it would determine if its a current up through that
    // day we set or total for that day."*
    //
    // `DATE_IN_PERIOD` asks "did this happen IN VIEW", which is right for a sum
    // and wrong for a BALANCE: filtered to a quiet Tuesday a balance counted
    // nothing and reported 0 for an account that plainly held money, and
    // filtered to today it reported the day's CHANGE as the balance. A running
    // total wants everything up to and including the period's LAST day.
    //
    // It reads the SAME period shapes, so a tracker's own `$goalPeriod` works
    // unchanged — which matters, because the period a tile is filtered to is not
    // the period its operation's page is on, and reaching for the page's
    // `$activePeriodDates` instead answers the wrong question entirely.
    case "DATE_ON_OR_BEFORE_PERIOD": {
      if (rightVal == null || rightVal === "") return true;   // no filter, no cut-off
      if (leftVal == null || leftVal === "") return false;
      const dayKey = (v) => {
        if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
        const d = new Date(v);
        if (isNaN(d.getTime())) return null;
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      };
      const lk = dayKey(leftVal);
      if (lk == null) return false;
      const isObj = typeof rightVal === "object" && !Array.isArray(rightVal);

      // A non-consecutive multi-pick ends on its LATEST day.
      if (isObj && rightVal.kind === "multi" && Array.isArray(rightVal.dates)) {
        const keys = rightVal.dates.map(dayKey).filter(Boolean).sort();
        if (!keys.length) return true;
        return lk <= keys[keys.length - 1];
      }
      const anchor = isObj ? rightVal.value : rightVal;
      if (anchor == null || anchor === "") return true;
      const ak = dayKey(anchor);
      if (ak == null) return false;
      const unit = isObj ? (rightVal.unit || "day") : "day";
      const spanRaw = isObj ? Number(rightVal.span) : 1;
      const span = Number.isFinite(spanRaw) && spanRaw > 1 ? Math.floor(spanRaw) : 1;

      // LOCAL calendar arithmetic, never `new Date("YYYY-MM-DD")` — that is UTC
      // midnight, which rolls a first-of-month anchor into the previous month
      // west of UTC (the 2026-07-19 defect).
      const [ay, am, ad] = ak.split("-").map(Number);
      const keyOf = (d) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      let end;
      if (unit === "week") {
        const x = new Date(ay, am - 1, ad);
        const dow = x.getDay();
        x.setDate(x.getDate() + (dow === 0 ? 0 : 7 - dow));   // through Sunday
        end = keyOf(x);
      } else if (unit === "month") {
        end = keyOf(new Date(ay, am, 0));                     // last day of the month
      } else if (unit === "year") {
        end = `${ay}-12-31`;
      } else {
        end = keyOf(new Date(ay, am - 1, ad + Math.max(1, span) - 1));
      }
      return lk <= end;
    }

    case "DATE_IN_PERIOD": {
      // Right shape can be:
      //   null/"" → wildcard (no filter set) → pass.
      //   "YYYY-MM-DD" → same-day match.
      //   { value: "YYYY-MM-DD", unit: "day"|"week"|"month"|"year", span?: N } →
      //     period match. `span > 1` is supported for unit:"day" only and
      //     widens the match to a rolling window of N days starting at value.
      //   { kind: "multi", dates: ["YYYY-MM-DD", ...] } → OR-match: leftVal
      //     passes if its day-key equals ANY date in the array.
      if (rightVal == null || rightVal === "") return true;
      if (leftVal == null || leftVal === "") return false;
      const isObj = typeof rightVal === "object" && !Array.isArray(rightVal);
      const dayKey = (v) => {
        if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
        const d = new Date(v);
        if (isNaN(d.getTime())) return null;
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      };
      // Multi-date OR-match short-circuit.
      if (isObj && rightVal.kind === "multi" && Array.isArray(rightVal.dates)) {
        const lk = dayKey(leftVal);
        if (lk == null) return false;
        for (const ds of rightVal.dates) {
          const rk = dayKey(ds);
          if (rk != null && rk === lk) return true;
        }
        return false;
      }
      const anchor = isObj ? rightVal.value : rightVal;
      const unit = isObj ? (rightVal.unit || "day") : "day";
      const spanRaw = isObj ? Number(rightVal.span) : 1;
      const span = Number.isFinite(spanRaw) && spanRaw > 1 ? Math.floor(spanRaw) : 1;
      if (anchor == null || anchor === "") return true;
      if (unit === "day") {
        const lk = dayKey(leftVal); const rk = dayKey(anchor);
        if (lk == null || rk == null) return false;
        if (span <= 1) return lk === rk;
        // Multi-day span: leftVal must fall in [rk, rk + span) by calendar day.
        const [ry, rm, rd] = rk.split("-").map(Number);
        const startMs = new Date(ry, rm - 1, rd).getTime();
        const [ly, lm, ld] = lk.split("-").map(Number);
        const leftMs = new Date(ly, lm - 1, ld).getTime();
        const dayMs = 24 * 60 * 60 * 1000;
        const diffDays = Math.round((leftMs - startMs) / dayMs);
        return diffDays >= 0 && diffDays < span;
      }
      // Parse as LOCAL calendar dates (via dayKey), NOT UTC. `new Date("2026-06-01")`
      // is UTC midnight, which in a west-of-UTC tz rolls the first-of-month anchor
      // back to the previous month (May 31) — so a month filter matched only its
      // anchor day and a full month rendered just the first day (user 2026-07-19).
      // expandPeriod already enumerates locally; this keeps visibility consistent.
      const localDate = (v) => {
        const k = dayKey(v);
        if (!k) return null;
        const [yy, mm, dd] = k.split("-").map(Number);
        return new Date(yy, mm - 1, dd);
      };
      const da = localDate(leftVal); const db = localDate(anchor);
      if (!da || !db) return false;
      if (unit === "week") {
        const weekStart = (d) => {
          const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
          const dow = x.getDay();
          const offset = dow === 0 ? -6 : 1 - dow;
          x.setDate(x.getDate() + offset);
          return x.getTime();
        };
        return weekStart(da) === weekStart(db);
      }
      if (unit === "month") {
        return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth();
      }
      if (unit === "year") {
        return da.getFullYear() === db.getFullYear();
      }
      return false;
    }
    // The three partition the timeline: for any parseable day exactly one is
    // true. All read `dayKeyOf` so a bare "YYYY-MM-DD" is never re-parsed into
    // the previous local evening — see the helper's note.
    case "DATE_BEFORE_TODAY": {
      const k = dayKeyOf(leftVal);
      return k != null && k < todayKey();
    }
    case "DATE_IS_TODAY": {
      const k = dayKeyOf(leftVal);
      return k != null && k === todayKey();
    }
    case "DATE_AFTER_TODAY": {
      const k = dayKeyOf(leftVal);
      return k != null && k > todayKey();
    }
    case "DATE_WITHIN_DAYS": {
      if (!leftVal) return false;
      const d = new Date(leftVal);
      if (isNaN(d.getTime())) return false;
      // Normalize both to midnight so partial-day offsets don't affect the count
      d.setHours(0, 0, 0, 0);
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const n = parseInt(rightVal) || 7;
      const diffDays = Math.round((d - today) / (1000 * 60 * 60 * 24));
      return diffDays >= 0 && diffDays <= n;
    }
    default: return false;
  }
}

/**
 * Evaluate a condition group (AND or OR).
 */
export function evalGroup(group, $vars) {
  const { operator = "AND", rules = [] } = group;
  if (rules.length === 0) return true;

  // A rules entry is either a leaf rule (has `comparator`) or a nested group (has `rules`)
  const evaluate = (entry) => {
    if (Array.isArray(entry?.rules)) return evalGroup(entry, $vars);
    return evalRule(entry, $vars);
  };

  if (operator === "OR") return rules.some(evaluate);
  return rules.every(evaluate);
}

// ----- Record-path predicate evaluation (used by FIND) -----------------------
// FIND iterates a collection internally; each rule's `left` is a dotted path
// on the current record (`label`, `fields.<fid>.value`, `_ancestors`). The
// right side is still a regular expression resolved against $vars.

// ── FIND BY ID IS A LOOKUP, NOT A SCAN ─────────────────────────────────────
// Index per collection ARRAY IDENTITY. The optimistic publishes that add to a
// collection mid-sweep REPLACE the array (`$vars.$allX = [...arr, stub]`), so a
// stale index cannot survive an addition; the read-model patch mutates ENTRIES
// in place, which keeps the same objects and so stays correct.
const _idIndexCache = new WeakMap();
export function idIndexFor(list) {
  if (!Array.isArray(list)) return new Map();
  const hit = _idIndexCache.get(list);
  if (hit) return hit;
  const m = new Map();
  for (const it of list) if (it && it.id != null && !m.has(it.id)) m.set(it.id, it);
  _idIndexCache.set(list, m);
  return m;
}

// ── Occurrences of a module (2026-10-21) ─────────────────────────────────
// A list → Map(moduleId → [[position, record], …]), built once per list
// identity like idIndexFor. "Occurrences of Exercise" reads exactly those rows
// instead of testing every record (poms: 28,634, 17,562 of them files).
const _moduleIndexCache = new WeakMap();
export function moduleIndexFor(list) {
  if (!Array.isArray(list)) return new Map();
  const hit = _moduleIndexCache.get(list);
  if (hit) return hit;
  const m = new Map();
  list.forEach((it, i) => {
    const mid = it?.moduleId ?? it?.templateId;
    if (!mid) return;
    let rows = m.get(mid);
    if (!rows) m.set(mid, (rows = []));
    rows.push([i, it]);
  });
  _moduleIndexCache.set(list, m);
  return m;
}

/** The records of `list` placing any of `moduleIds`, in the list's own order. PURE. */
export function recordsOfModules(list, moduleIds) {
  const idx = moduleIndexFor(list);
  const ids = [...new Set((moduleIds || []).filter(Boolean))];
  if (ids.length === 1) return (idx.get(ids[0]) || []).map(([, r]) => r);
  const rows = ids.flatMap((id) => idx.get(id) || []);
  rows.sort((a, b) => a[0] - b[0]);
  return rows.map(([, r]) => r);
}

/** Module ids from a cfg value: an array or one id; each may be an expression (a record → its moduleId). */
export function resolveModuleIds(raw, $vars) {
  if (raw == null || raw === "") return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const v of list) {
    const r = typeof v === "string" && v.startsWith("$") ? resolveExpr(v, $vars) : v;
    for (const x of Array.isArray(r) ? r : [r]) {
      if (x && typeof x === "object") { const id = x.moduleId ?? x.templateId ?? x.id; if (id) out.push(id); }
      else if (typeof x === "string" && x) out.push(x);
    }
  }
  return out;
}

/**
 * The id a predicate asks for when it is EXACTLY `id IS <x>`, else null.
 * One plain rule only: a second rule, a nested group, or any other comparator
 * means the scan still has to run.
 */
export function singleIdEquals(predicate, $vars) {
  const rules = predicate?.rules;
  if (!Array.isArray(rules) || rules.length !== 1) return null;
  const r = rules[0];
  if (!r || Array.isArray(r.rules) || r.comparator !== "IS") return null;
  const left = typeof r.left === "string" ? r.left.replace(/^\$(item|record)\./, "") : "";
  if (left !== "id") return null;
  const v = resolveExpr(r.right, $vars);
  return typeof v === "string" && v ? v : null;
}

function recordsOnDaySet(list, { fieldId, day }) { return new Set(recordsOnDay(list, fieldId, day)); }

/**
 * The day SAME_DAY compares ("YYYY-MM-DD"), else null: a bare date verbatim,
 * anything else read through Date in the local zone. (Not `dayKeyOf`, which
 * slices a timestamp's first ten characters — SAME_DAY has always read the
 * timestamp's LOCAL day, and the index must agree with it exactly.)
 */
export function sameDayKey(v) {
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  if (v == null || v === "") return null;
  const d = new Date(v);
  if (isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * When an AND condition holds a plain `fields.<id>.value SAME_DAY <day>` rule,
 * the field and day it asks for — the FIND can then read that day's records
 * from an index instead of testing every record. Null otherwise (an OR group,
 * no such rule, or a right side that is not a single day).
 */
export function sameDayRuleOf(predicate, $vars) {
  if (!predicate || (predicate.operator || "AND") !== "AND" || !Array.isArray(predicate.rules)) return null;
  for (const r of predicate.rules) {
    if (!r || Array.isArray(r.rules) || r.comparator !== "SAME_DAY") continue;
    const m = /^(?:\$item\.|\$record\.)?fields\.([^.]+)\.value$/.exec(typeof r.left === "string" ? r.left : "");
    if (!m) continue;
    const right = resolveExpr(r.right, $vars);
    if (typeof right !== "string") continue; // a period object or nothing: leave it to the scan
    const day = sameDayKey(right);
    if (day) return { fieldId: m[1], day };
  }
  return null;
}

const _dayIndexes = new WeakMap(); // list -> Map(fieldId -> { byDay: Map(day -> idx[]), other: idx[] })
/**
 * The records of `list` (in list order) whose `fieldId` falls on `day`, plus
 * every record whose value is not a plain date — those are still tested by the
 * condition, so nothing that could match is left out. A record with NO value is left out (it cannot match).
 * Built once per list.
 */
export function recordsOnDay(list, fieldId, day) {
  let byField = _dayIndexes.get(list);
  if (!byField) { byField = new Map(); _dayIndexes.set(list, byField); }
  let ix = byField.get(fieldId);
  if (!ix) {
    ix = { byDay: new Map(), other: [] };
    list.forEach((rec, i) => {
      const v = resolveRecordPath(rec, `fields.${fieldId}.value`);
      // No value can never be SAME_DAY a concrete day (evalRule: an empty left is false), so it is not indexed at
      // all — most rows carry no value for any one date field, and keeping them made the index a full scan.
      if (v == null || v === "") return;
      const k = sameDayKey(v);
      if (k == null) { ix.other.push(i); return; }
      if (!ix.byDay.has(k)) ix.byDay.set(k, []);
      ix.byDay.get(k).push(i);
    });
    byField.set(fieldId, ix);
  }
  const hits = ix.byDay.get(day) || [];
  const idxs = ix.other.length ? [...hits, ...ix.other].sort((a, b) => a - b) : hits;
  return idxs.map((i) => list[i]);
}

/**
 * When an AND condition holds a plain `_ancestors HAS_ANCESTOR <one id>` rule, that id — the FIND can then read
 * the records under it from an index instead of testing every record. Null otherwise.
 */
export function hasAncestorRuleOf(predicate, $vars) {
  if (!predicate || (predicate.operator || "AND") !== "AND" || !Array.isArray(predicate.rules)) return null;
  for (const r of predicate.rules) {
    if (!r || Array.isArray(r.rules) || r.comparator !== "HAS_ANCESTOR") continue;
    if (!/^(?:\$item\.|\$record\.)?_ancestors$/.test(typeof r.left === "string" ? r.left : "")) continue;
    const right = resolveExpr(r.right, $vars);
    if ((typeof right === "string" && right) || typeof right === "number") return String(right);
  }
  return null;
}

const _fieldStringIndexes = new WeakMap(); // list -> Map(fieldId -> Map(String(value) -> idx[]))
/**
 * The records of `list` (in order) whose `fields.<fieldId>.value`, as a string, equals `target` as a string — exactly
 * the IS comparator (`String(left) === String(right)`), so nothing IS would keep is left out. A loop asks this
 * (2026-11-22: Build Schedule's day-column loop matched 60 of 3,060 containers under the Schedule page).
 */
export function recordsWithFieldString(list, fieldId, target) {
  let perField = _fieldStringIndexes.get(list);
  if (!perField) { perField = new Map(); _fieldStringIndexes.set(list, perField); }
  let ix = perField.get(fieldId);
  if (!ix) {
    ix = new Map();
    list.forEach((rec, i) => {
      const k = String(resolveRecordPath(rec, `fields.${fieldId}.value`));
      if (!ix.has(k)) ix.set(k, []);
      ix.get(k).push(i);
    });
    perField.set(fieldId, ix);
  }
  return (ix.get(String(target)) || []).map((i) => list[i]);
}

const _ancestorIndexes = new WeakMap(); // list -> { asks, byAncestor: Map(id -> idx[]) | null }
/**
 * The records of `list` (in list order) that carry `ancestorId` in their `_ancestors`, or null = "scan it".
 * The index is built on the SECOND ask of a list: a list is often asked once and then replaced (a CREATE makes a
 * new array), and building for one ask costs more than the scan it replaces. `Schedule: Build Schedule` asks the
 * same list once per off-screen day column (~60): ~1.4M record tests per date step on poms grid (2026-11-06).
 */
export function recordsUnder(list, ancestorId, { now = false } = {}) {
  let e = _ancestorIndexes.get(list);
  if (!e) { e = { asks: 0, byAncestor: null }; _ancestorIndexes.set(list, e); }
  if (!e.byAncestor) {
    // A LOOP asks with `now`: each of its items runs a whole condition through variable expressions (~23µs a
    // container), so the index (a few ms) pays for itself on the first ask (2026-11-22, 3,060 containers, 72ms).
    if (++e.asks < 2 && !now) return null;
    const ix = new Map();
    list.forEach((rec, i) => {
      const anc = resolveRecordPath(rec, "_ancestors");
      if (!Array.isArray(anc)) return;
      const seen = new Set();
      for (const a of anc) {
        const k = String(a);
        if (seen.has(k)) continue;
        seen.add(k);
        if (!ix.has(k)) ix.set(k, []);
        ix.get(k).push(i);
      }
    });
    e.byAncestor = ix;
  }
  return (e.byAncestor.get(ancestorId) || []).map((i) => list[i]);
}

/**
 * When an AND condition holds a plain `parentId IS <one id>` rule, that id — the FIND can then read that parent's
 * records from an index instead of testing every record. Null otherwise (an OR group, no such rule, an empty right).
 * `Day Page: Add Reading` runs four such FINDs over every occurrence, once per day per book (2026-11-10, ~300ms of a
 * date step on poms grid).
 */
export function parentRuleOf(predicate, $vars) {
  if (!predicate || (predicate.operator || "AND") !== "AND" || !Array.isArray(predicate.rules)) return null;
  for (const r of predicate.rules) {
    if (!r || Array.isArray(r.rules) || r.comparator !== "IS") continue;
    if (!/^(?:\$item\.|\$record\.)?parentId$/.test(typeof r.left === "string" ? r.left : "")) continue;
    const right = resolveExpr(r.right, $vars);
    if ((typeof right === "string" && right) || typeof right === "number") return String(right);
  }
  return null;
}

const _parentIndexes = new WeakMap(); // list -> Map(parentId -> record[])
/**
 * The records of `list` (in list order) whose `parentId` is `parentId`. Built once per list identity, like
 * idIndexFor: an addition REPLACES the array, a move is structural (the read model is rebuilt), and the in-place
 * read-model patch never changes a parentId. The condition still runs on every returned record.
 */
export function recordsWithParent(list, parentId) {
  let ix = _parentIndexes.get(list);
  if (!ix) {
    ix = new Map();
    for (const rec of list) {
      const p = rec?.parentId;
      if (p == null || p === "") continue;
      const k = String(p);
      if (!ix.has(k)) ix.set(k, []);
      ix.get(k).push(rec);
    }
    _parentIndexes.set(list, ix);
  }
  return ix.get(parentId) || [];
}

export function resolveRecordPath(record, path) {
  if (record == null || !path) return null;
  // Tolerate legacy `$item.X` / `$record.X` predicates from seed data — the
  // editor writes bare record paths (`label`, `fields.X.value`) going
  // forward, but DB rows saved under older patterns carry these prefixes
  // (`$record.` appears in optionsSource find predicates, e.g. the Account
  // picker's `$record._ancestors HAS_ANCESTOR <library>`). Stripping here
  // means we never need to touch existing data.
  const normalized = path.startsWith("$item.") ? path.slice(6)
    : path.startsWith("$record.") ? path.slice(8)
    : path;
  const parts = String(normalized).split(".");
  let cur = record;
  for (const seg of parts) {
    if (cur == null) return null;
    cur = cur[seg];
  }
  return cur ?? null;
}

// The comparator switch with the LEFT side ALREADY RESOLVED. Split out of
// `evalRuleAgainstRecord` for the one caller that has the resolved value in
// hand: the FIND candidate breakdown resolves each record path for DISPLAY and
// then used to pay for the identical walk a second time inside the match.
// Both entry points share this body, so the comparator semantics cannot drift.
export function evalRuleWithLeftValue(rule, leftVal, $vars) {
  // Reuse the comparator switch by feeding evalRule a synthetic rule whose
  // `left` is a literal already-resolved value. The simplest way is to bind
  // a temporary $-var and rewrite the rule to reference it.
  // Use a unique key per call so concurrent evaluations don't clobber each
  // other (evalRule reads $vars synchronously so this is fine).
  const key = "$__find_left__";
  const prev = $vars[key];
  $vars[key] = leftVal;
  try {
    return evalRule({ ...rule, left: key }, $vars);
  } finally {
    $vars[key] = prev;
  }
}

// A record rule's LEFT is a path on the record — or a variable (`$this.fields.X.value`, the row being edited in a
// dropdown's options rule), so a rule can say "when this row has no show picked yet". `$item.` / `$record.` stay
// record paths (resolveRecordPath strips them).
export const isVarLeft = (left) => typeof left === "string" && left.startsWith("$") && !/^\$(item|record)\./.test(left);

export function evalRuleAgainstRecord(rule, record, $vars) {
  const leftVal = isVarLeft(rule.left) ? (resolveExpr(rule.left, $vars) ?? null) : resolveRecordPath(record, rule.left);
  return evalRuleWithLeftValue(rule, leftVal, $vars);
}

export function evalGroupAgainstRecord(group, record, $vars) {
  const { operator = "AND", rules = [] } = group;
  if (rules.length === 0) return true;
  const evaluate = (entry) => {
    if (Array.isArray(entry?.rules)) return evalGroupAgainstRecord(entry, record, $vars);
    return evalRuleAgainstRecord(entry, record, $vars);
  };
  if (operator === "OR") return rules.some(evaluate);
  return rules.every(evaluate);
}

// ============================================================
// ACTION EXECUTOR
// ============================================================

/**
 * Execute a single action by type + config.
 * Shared by executeSteps and any direct callers.
 *
 * context._executors = { executePipeline, executeOperation } — injected by executePipeline
 * to avoid circular imports for the RUN_OPERATION case.
 */
export function executeActionItem(type, cfg, $vars, context, transaction) {
  const { state, fieldsById = {}, occurrencesById = {}, operationsById = {}, modulesById = {}, foldersById = {} } = context;
  const updates = [];

  switch (type) {
    // ---- Variable operations: mutate $vars in-place, no updates emitted ----
    case "INIT_VAR": {
      // cfg.value can be a literal (number, string), cfg.expr can be a resolveExpr expression,
      // cfg.arrayOf can be an array of expressions (each resolved) for literal-array initialization.
      // cfg.fallback / cfg.fallback2 — if the primary expr resolves to null/undefined, try these in order.
      let initVal;
      if (cfg.arrayOf !== undefined) {
        const items = Array.isArray(cfg.arrayOf) ? cfg.arrayOf : [cfg.arrayOf];
        initVal = items.map(x => resolveExpr(x, $vars));
      } else if (cfg.expr !== undefined) {
        initVal = resolveExpr(cfg.expr, $vars);
        if ((initVal === undefined || initVal === null) && cfg.fallback !== undefined) {
          initVal = resolveExpr(cfg.fallback, $vars);
        }
        if ((initVal === undefined || initVal === null) && cfg.fallback2 !== undefined) {
          initVal = resolveExpr(cfg.fallback2, $vars);
        }
      } else {
        // RESOLVE `value` TOO — the third case in this family to need it.
        // This assigned `cfg.value` RAW, so `value: "${$n}"` stored six literal
        // characters and `value: "literal:"` stored the eight-character word.
        // `resolveExpr` is what performs `${...}` interpolation and strips the
        // `literal:` prefix, and it was never reached; a step written that way
        // then failed every comparison made against it, silently.
        //
        // `SET_VAR` had the identical defect (fixed 2026-08-19) and
        // `MULTIPLY_VAR`'s own comment records it a third time. Measured on poms
        // grid before changing a shared case: of 295 INIT_VAR steps, 221 use
        // `expr` and are untouched; 73 use `value`, of which 39 are numbers, 5
        // objects and 28 plain strings — all returned unchanged by resolveExpr —
        // and exactly ONE changes: `Schedule: Place Cycle Day`'s
        // `$cycTplId = "literal:"`, which was meant to be empty and was holding
        // the word. That is a fix, not a regression.
        // Only when there IS a value: `resolveExpr(undefined)` returns null,
        // which would satisfy the `!== undefined` guard below and assign null
        // where a step carrying NEITHER key has always defaulted to 0.
        initVal = cfg.value === undefined ? undefined : resolveExpr(cfg.value, $vars);
      }
      $vars[cfg.name] = initVal !== undefined ? initVal : 0;
      break;
    }
    case "SET_VAR": {
      // RESOLVE WHICHEVER KEY THE STEP CARRIES. This read `cfg.expr` only and
      // fell back to the RAW `cfg.value`, so a step written `value: "literal:1"`
      // stored the seven-character STRING "literal:1" — `resolveExpr` is what
      // strips that prefix, and it was never reached. The step then silently
      // failed every comparison made against it.
      //
      // Identical to the defect the MULTIPLY_VAR case below already records
      // ("was `expr`-only, so a caller passing `by: 240` got
      // resolveExpr(undefined) → NaN → the multiply silently no-op'd"). Same
      // shape, same silence, one case further up.
      //
      // Measured on poms grid 2026-08-19: of 55 stored SET_VAR steps, 38 use
      // `expr` and are unaffected; 17 use `value`, of which 16 were wrong — 13
      // holding an unstripped `literal:` and 3 holding an unresolved `$path`.
      // The 17th is the number 7, and `resolveExpr` returns non-strings as-is.
      $vars[cfg.name] = resolveExpr(cfg.expr ?? cfg.value, $vars) ?? null;
      break;
    }
    case "ADD_TO_VAR": {
      const addVal = Number(resolveExpr(cfg.expr, $vars)) || 0;
      $vars[cfg.name] = (Number($vars[cfg.name]) || 0) + addVal;
      break;
    }
    case "MULTIPLY_VAR": {
      // Accept `cfg.by` (the form INCREMENT_VAR/DIV_VAR use) AND `cfg.expr`.
      // Was `expr`-only, so a caller passing `by: 240` got resolveExpr(undefined)
      // → NaN → the multiply silently no-op'd (the canvas-fan-out bug: every card
      // landed at the base x/y because $col*240 / $row*150 always came out 0).
      const mulVal = Number(resolveExpr(cfg.by ?? cfg.expr, $vars)) || Number(cfg.by) || 1;
      $vars[cfg.name] = (Number($vars[cfg.name]) || 0) * mulVal;
      break;
    }
    case "PUSH_TO_VAR": {
      // Push a value onto an array variable. Creates the array if it doesn't exist.
      const pushVal = resolveExpr(cfg.expr, $vars) ?? cfg.value;
      if (!Array.isArray($vars[cfg.name])) $vars[cfg.name] = [];
      $vars[cfg.name] = [...$vars[cfg.name], pushVal];
      break;
    }
    case "PUSH_TO_ARRAY": {
      // Push an object row (or primitive) onto an array variable.
      // cfg: { name: string, value: object | any }
      // When cfg.value is a plain object, EVERY string leaf is resolved (deeply)
      // so you can write flat rows — { label: "$book.label", pages:
      // "$book.fields.<id>.value" } — or a nested one like a TipTap node,
      // { type: "moduleEmbed", attrs: { occurrenceId: "$task.id" } }, whose id
      // sits a level down. Resolving only the top level left the literal
      // "$task.id" in every embed the day-page ops pushed (21 of them on the
      // live grid) — same deep-resolve UPDATE's object branch already does.
      const arrName = cfg.name;
      if (!arrName) break;
      if (!Array.isArray($vars[arrName])) $vars[arrName] = [];
      if (cfg.value !== null && typeof cfg.value === "object" && !Array.isArray(cfg.value)) {
        $vars[arrName] = [...$vars[arrName], deepResolveExpr(cfg.value, $vars)];
      } else {
        const pv = resolveExpr(cfg.value, $vars);
        $vars[arrName] = [...$vars[arrName], pv];
      }
      break;
    }
    // ── Value manipulator (task #31) ────────────────────────────────────
    // JS-equivalent ops on local $vars. Each action reads / writes
    // $vars[cfg.name] in place. Pure — no effects emitted.

    case "SPLIT_STRING": {
      // cfg: { name, by? (default " "), to? (writes back into a different var) }
      const src = $vars[cfg.name];
      const sep = resolveExpr(cfg.by, $vars) ?? cfg.by ?? " ";
      const out = (typeof src === "string") ? src.split(sep) : (src == null ? [] : [src]);
      const target = cfg.to || cfg.name;
      $vars[target] = out;
      break;
    }
    case "JOIN_ARRAY": {
      // cfg: { name, by? (default ""), to? }
      const src = $vars[cfg.name];
      const sep = resolveExpr(cfg.by, $vars) ?? cfg.by ?? "";
      const out = Array.isArray(src) ? src.join(sep) : (src == null ? "" : String(src));
      const target = cfg.to || cfg.name;
      $vars[target] = out;
      break;
    }
    case "SORT_VAR": {
      // cfg: { name, direction? ("asc"|"desc"), by? (key for object array) }
      const src = $vars[cfg.name];
      if (!Array.isArray(src)) break;
      const direction = (cfg.direction === "desc") ? -1 : 1;
      const key = cfg.by || null;
      const sorted = [...src].sort((a, b) => {
        const av = key ? (a?.[key] ?? null) : a;
        const bv = key ? (b?.[key] ?? null) : b;
        if (av == null && bv == null) return 0;
        if (av == null) return 1 * direction;
        if (bv == null) return -1 * direction;
        if (av < bv) return -1 * direction;
        if (av > bv) return 1 * direction;
        return 0;
      });
      $vars[cfg.name] = sorted;
      break;
    }
    case "REMOVE_FROM_VAR": {
      // cfg: { name, at? (index), value? (literal to remove first match) }
      const src = $vars[cfg.name];
      if (!Array.isArray(src)) break;
      if (cfg.at != null) {
        const i = Number(resolveExpr(cfg.at, $vars));
        if (Number.isFinite(i) && i >= 0 && i < src.length) {
          const out = [...src];
          out.splice(i, 1);
          $vars[cfg.name] = out;
        }
      } else if ("value" in cfg) {
        const v = resolveExpr(cfg.value, $vars);
        const idx = src.indexOf(v);
        if (idx >= 0) {
          const out = [...src];
          out.splice(idx, 1);
          $vars[cfg.name] = out;
        }
      }
      break;
    }
    case "REPLACE_IN_VAR": {
      // cfg: { name, at (index), value (resolved expr) }
      const src = $vars[cfg.name];
      if (!Array.isArray(src)) break;
      const i = Number(resolveExpr(cfg.at, $vars));
      if (!Number.isFinite(i) || i < 0 || i >= src.length) break;
      const v = resolveExpr(cfg.value, $vars);
      const out = [...src];
      out[i] = v;
      $vars[cfg.name] = out;
      break;
    }
    case "MERGE_ARRAY": {
      // cfg: { name, with (expr → array), unique? (bool) }
      const src = Array.isArray($vars[cfg.name]) ? $vars[cfg.name] : [];
      const incoming = resolveExpr(cfg.with, $vars);
      const incomingArr = Array.isArray(incoming) ? incoming : (incoming == null ? [] : [incoming]);
      let out = [...src, ...incomingArr];
      if (cfg.unique) {
        const seen = new Set();
        out = out.filter(v => {
          const key = (typeof v === "object" && v !== null) ? JSON.stringify(v) : v;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }
      $vars[cfg.name] = out;
      break;
    }
    case "TYPE_OF": {
      // cfg: { name, to? } — write the JS-type of the var to `to` (default $type).
      const src = $vars[cfg.name];
      let t;
      if (Array.isArray(src)) t = "array";
      else if (src === null) t = "null";
      else t = typeof src;
      $vars[cfg.to || "$type"] = t;
      break;
    }
    case "ARRAY_LENGTH": {
      // cfg: { name, to? } — write length to `to` (default $length).
      const src = $vars[cfg.name];
      const len = Array.isArray(src) ? src.length : (typeof src === "string" ? src.length : 0);
      $vars[cfg.to || "$length"] = len;
      break;
    }

    // ---- GROUP_BY: group an array of objects by a dotted path ----
    // cfg: { name, by, to? }
    //   name — source array var
    //   by   — dotted path to extract group key from each element
    //          (e.g. "type", "fields.dateFieldId.value", "meta.scheduleSlot")
    //   to   — destination var, default $groups
    //
    // Output: object map keyed by group value, each value is an array
    // of the matching input items (insertion-ordered). Null/undefined
    // keys go under the literal "null" string for predictable lookup.
    // Use case: "purchases by account", "tasks by day", "rows by status".
    case "GROUP_BY": {
      const src = $vars[cfg.name];
      const byPath = cfg.by ? String(cfg.by) : null;
      if (!Array.isArray(src) || !byPath) {
        $vars[cfg.to || "$groups"] = {};
        break;
      }
      const groups = {};
      for (const item of src) {
        const k = byPath.split(".").reduce((acc, key) => (acc == null ? acc : acc[key]), item);
        const groupKey = (k == null) ? "null" : String(k);
        if (!groups[groupKey]) groups[groupKey] = [];
        groups[groupKey].push(item);
      }
      $vars[cfg.to || "$groups"] = groups;
      break;
    }

    // ---- MAP_VAR: transform each element of an array via an expression ----
    // cfg: { name, as?, expr, to? }
    //   name — source array var
    //   as   — element variable name, default "$item" (also writes $index)
    //   expr — expression evaluated per element; can reference $item / $index
    //   to   — destination var, default `name` (in-place)
    //
    // Sets $vars[as] + $vars.$index for each iteration, then restores the
    // PRIOR values after the loop so this action doesn't leak temporary
    // bindings into the surrounding scope.
    case "MAP_VAR": {
      const src = $vars[cfg.name];
      if (!Array.isArray(src)) break;
      const asName = cfg.as || "$item";
      // Save prior values to restore after — important when MAP_VAR runs
      // inside a LOOP that already uses $item.
      const priorItem = $vars[asName];
      const priorIndex = $vars.$index;
      const out = [];
      for (let i = 0; i < src.length; i++) {
        $vars[asName] = src[i];
        $vars.$index = i;
        out.push(resolveExpr(cfg.expr, $vars));
      }
      $vars[asName] = priorItem;
      $vars.$index = priorIndex;
      $vars[cfg.to || cfg.name] = out;
      break;
    }

    // ---- FILTER_VAR: keep elements matching a comparator ----
    // cfg: { name, as?, comparator?, right?, to? }
    //   name       — source array var
    //   as         — element variable name, default "$item"
    //   comparator — name from evalRule's comparator set (default "IS")
    //   right      — comparison right value (resolved via resolveExpr)
    //
    // Simpler than a full predicate group — for the common "keep entries
    // where each.field IS value" pattern. Predicate-group filtering can
    // be done by wrapping in an IF inside a LOOP. This action covers the
    // 90% case in one line.
    case "FILTER_VAR": {
      const src = $vars[cfg.name];
      if (!Array.isArray(src)) break;
      const asName = cfg.as || "$item";
      const comp = cfg.comparator || "IS";
      const priorItem = $vars[asName];
      const out = [];
      for (const el of src) {
        $vars[asName] = el;
        const rightVal = resolveExpr(cfg.right, $vars);
        const rule = { left: asName, comparator: comp, right: rightVal };
        if (evalRule(rule, $vars)) out.push(el);
      }
      $vars[asName] = priorItem;
      $vars[cfg.to || cfg.name] = out;
      break;
    }

    // ---- ARRAY_AT: index into array (or string), negative-friendly ----
    // cfg: { name, index, to? } — `index` resolves via resolveExpr.
    // Negative indices count from the end (-1 = last). Writes undefined
    // (not null) when out of bounds.
    case "ARRAY_AT": {
      const src = $vars[cfg.name];
      const idx = Number(resolveExpr(cfg.index, $vars));
      if (!Number.isFinite(idx)) {
        $vars[cfg.to || "$item"] = undefined;
        break;
      }
      if (Array.isArray(src)) {
        const i = idx < 0 ? src.length + idx : idx;
        $vars[cfg.to || "$item"] = (i >= 0 && i < src.length) ? src[i] : undefined;
      } else if (typeof src === "string") {
        const i = idx < 0 ? src.length + idx : idx;
        $vars[cfg.to || "$item"] = (i >= 0 && i < src.length) ? src.charAt(i) : undefined;
      } else {
        $vars[cfg.to || "$item"] = undefined;
      }
      break;
    }

    // ---- INDEX_OF_VAR: find index of a value in an array/string ----
    // cfg: { name, find, to? } — `find` resolves via resolveExpr.
    // Writes the integer index to `to` (default $index). -1 when missing.
    case "INDEX_OF_VAR": {
      const src = $vars[cfg.name];
      const find = resolveExpr(cfg.find, $vars);
      if (Array.isArray(src)) {
        $vars[cfg.to || "$index"] = src.indexOf(find);
      } else if (typeof src === "string") {
        $vars[cfg.to || "$index"] = src.indexOf(String(find ?? ""));
      } else {
        $vars[cfg.to || "$index"] = -1;
      }
      break;
    }

    // ---- TO_LOWER / TO_UPPER: case conversion ----
    // cfg: { name, to? } — `to` defaults to name (in-place).
    case "TO_LOWER": {
      const src = $vars[cfg.name];
      if (typeof src === "string") $vars[cfg.to || cfg.name] = src.toLowerCase();
      break;
    }
    case "TO_UPPER": {
      const src = $vars[cfg.name];
      if (typeof src === "string") $vars[cfg.to || cfg.name] = src.toUpperCase();
      break;
    }

    // ---- TRIM: strip whitespace ----
    case "TRIM_STRING": {
      const src = $vars[cfg.name];
      if (typeof src === "string") $vars[cfg.to || cfg.name] = src.trim();
      break;
    }

    // ---- REPLACE_STRING: find/replace within a string ----
    // cfg: { name, find, replace, all?, to? }
    // `find` and `replace` resolve via resolveExpr. `all:true` replaces every
    // occurrence (no regex — literal substring); default replaces only first.
    case "REPLACE_STRING": {
      const src = $vars[cfg.name];
      if (typeof src !== "string") break;
      const find = String(resolveExpr(cfg.find, $vars) ?? "");
      const replace = String(resolveExpr(cfg.replace, $vars) ?? "");
      if (find === "") break;
      let out;
      if (cfg.all === true) out = src.split(find).join(replace);
      else out = src.replace(find, replace);
      $vars[cfg.to || cfg.name] = out;
      break;
    }

    // ---- CONTAINS_STRING: test substring presence ----
    // cfg: { name, find, to? } — writes boolean to `to` (default $contains).
    case "CONTAINS_STRING": {
      const src = $vars[cfg.name];
      if (typeof src !== "string") {
        $vars[cfg.to || "$contains"] = false;
        break;
      }
      const find = String(resolveExpr(cfg.find, $vars) ?? "");
      $vars[cfg.to || "$contains"] = find === "" ? true : src.includes(find);
      break;
    }

    // ---- CONCAT_STRINGS: join multiple values into one string ----
    // cfg: { values: [expr...], separator?, to? }
    // Each value is resolved via resolveExpr; nulls/undefineds → "".
    // separator defaults to "". `to` defaults to $concat.
    case "CONCAT_STRINGS": {
      const items = Array.isArray(cfg.values) ? cfg.values : [];
      const sep = String(resolveExpr(cfg.separator, $vars) ?? "");
      const out = items
        .map(x => {
          const v = resolveExpr(x, $vars);
          return v == null ? "" : String(v);
        })
        .join(sep);
      $vars[cfg.to || "$concat"] = out;
      break;
    }

    // ---- SLICE_VAR: take a sub-range of an array or string ----
    // cfg: { name, start?, end?, to? } — like `Array.prototype.slice`.
    // Defaults: start=0, end=length. Negative indices count from the end.
    // Writes to `to` (default: same var, mutating in place).
    // Common use: "last 5 entries" via `start: -5`.
    case "SLICE_VAR": {
      const src = $vars[cfg.name];
      const start = Number(resolveExpr(cfg.start, $vars));
      const end = cfg.end !== undefined ? Number(resolveExpr(cfg.end, $vars)) : undefined;
      if (Array.isArray(src) || typeof src === "string") {
        const startIdx = Number.isFinite(start) ? start : 0;
        const sliced = end === undefined || !Number.isFinite(end)
          ? src.slice(startIdx)
          : src.slice(startIdx, end);
        $vars[cfg.to || cfg.name] = sliced;
      }
      break;
    }

    // ---- UNIQUE_VAR: deduplicate an array (Set-style) ----
    // cfg: { name, to?, by? } — `by` optionally names a dotted path on each
    // object to dedupe by (e.g. "id" so [{id:1},{id:1},{id:2}] → 2 entries).
    // Defaults to identity comparison for primitives. Output preserves order
    // of first occurrence. Writes to `to` (default: same var).
    case "UNIQUE_VAR": {
      const src = $vars[cfg.name];
      if (Array.isArray(src)) {
        const byPath = cfg.by ? String(cfg.by) : null;
        const getKey = byPath
          ? (v) => byPath.split(".").reduce((acc, k) => (acc == null ? acc : acc[k]), v)
          : (v) => v;
        const seen = new Set();
        const out = [];
        for (const item of src) {
          const k = getKey(item);
          // Objects/arrays from non-trivial `by` paths still hash by their
          // string form — primitives just hash directly.
          const hash = (k != null && typeof k === "object") ? JSON.stringify(k) : k;
          if (seen.has(hash)) continue;
          seen.add(hash);
          out.push(item);
        }
        $vars[cfg.to || cfg.name] = out;
      }
      break;
    }

    // ---- REVERSE_VAR: reverse an array or string in place ----
    // cfg: { name, to? } — like `Array.prototype.reverse` (or string reverse).
    case "REVERSE_VAR": {
      const src = $vars[cfg.name];
      if (Array.isArray(src)) {
        $vars[cfg.to || cfg.name] = [...src].reverse();
      } else if (typeof src === "string") {
        $vars[cfg.to || cfg.name] = src.split("").reverse().join("");
      }
      break;
    }

    // ---- STREAK_VAR: consecutive-days-backward count ----
    // cfg: { name, by?, to?, today? } — given an array of dated rows, count
    // the number of consecutive days (going backward from `today`) where AT
    // LEAST ONE row's date matches. `by` is the dotted path to the date
    // value on each row (defaults to "date"). `today` overrides $today.
    //
    // Use case: "Current Streak" trackers — pass an array of completed-task
    // rows with their dates, get back the streak length. Pure computation,
    // no I/O. Stops at the first missing day.
    case "STREAK_VAR": {
      const src = $vars[cfg.name];
      const byPath = cfg.by ? String(cfg.by) : "date";
      const todayStr = resolveExpr(cfg.today, $vars) ?? $vars.$today;
      if (!Array.isArray(src) || src.length === 0 || !todayStr) {
        $vars[cfg.to || "$streak"] = 0;
        break;
      }
      // Extract and normalize dates to YYYY-MM-DD strings.
      const datesSet = new Set();
      for (const row of src) {
        if (row == null) continue;
        const raw = byPath.split(".").reduce((acc, k) => (acc == null ? acc : acc[k]), row);
        if (!raw) continue;
        const s = typeof raw === "string" ? raw.slice(0, 10) : null;
        if (s && /^\d{4}-\d{2}-\d{2}$/.test(s)) datesSet.add(s);
      }
      // Walk backward from today, count consecutive days present.
      const parseYMD = (s) => {
        const [y, m, d] = s.split("-").map(Number);
        return new Date(y, m - 1, d);
      };
      const formatYMD = (d) => {
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, "0");
        const dd = String(d.getDate()).padStart(2, "0");
        return `${y}-${m}-${dd}`;
      };
      let streak = 0;
      const cur = parseYMD(todayStr);
      if (Number.isNaN(cur.getTime())) {
        $vars[cfg.to || "$streak"] = 0;
        break;
      }
      // Safety cap at 3650 days (~10 years). Streaks longer than that
      // are vanishingly rare and would suggest bad input data.
      for (let i = 0; i < 3650; i++) {
        if (datesSet.has(formatYMD(cur))) {
          streak++;
          cur.setDate(cur.getDate() - 1);
        } else {
          break;
        }
      }
      $vars[cfg.to || "$streak"] = streak;
      break;
    }

    // ──────────────────────────────────────────────────────────────────────
    // Numeric aggregators over arrays. cfg: { name, by?, to? }
    //   name — source array var
    //   by   — optional dotted path to extract a numeric value from each
    //          element (defaults to identity — assumes elements are numbers)
    //   to   — destination var (defaults to $sum / $min / $max / $avg)
    // All four short-circuit cleanly on non-arrays (write 0 / null).
    // Pattern saves the LOOP+ADD_TO_VAR boilerplate for the common case.
    // ──────────────────────────────────────────────────────────────────────
    case "SUM_VAR":
    case "MIN_VAR":
    case "MAX_VAR":
    case "AVG_VAR": {
      const src = $vars[cfg.name];
      const byPath = cfg.by ? String(cfg.by) : null;
      const pick = byPath
        ? (v) => {
            const r = byPath.split(".").reduce((acc, k) => (acc == null ? acc : acc[k]), v);
            return typeof r === "number" ? r : Number(r);
          }
        : (v) => (typeof v === "number" ? v : Number(v));
      const defaultName =
        type === "SUM_VAR" ? "$sum" :
        type === "MIN_VAR" ? "$min" :
        type === "MAX_VAR" ? "$max" : "$avg";
      if (!Array.isArray(src) || src.length === 0) {
        // Empty / missing → 0 for SUM/AVG, null for MIN/MAX (no meaningful answer).
        $vars[cfg.to || defaultName] =
          (type === "SUM_VAR" || type === "AVG_VAR") ? 0 : null;
        break;
      }
      const nums = src.map(pick).filter((n) => Number.isFinite(n));
      if (nums.length === 0) {
        $vars[cfg.to || defaultName] =
          (type === "SUM_VAR" || type === "AVG_VAR") ? 0 : null;
        break;
      }
      let result;
      if (type === "SUM_VAR") result = nums.reduce((a, b) => a + b, 0);
      else if (type === "MIN_VAR") result = Math.min(...nums);
      else if (type === "MAX_VAR") result = Math.max(...nums);
      else /* AVG_VAR */ {
        const sum = nums.reduce((a, b) => a + b, 0);
        // Two-decimal rounding to match DIV_VAR's precision convention.
        result = Math.round((sum / nums.length) * 100) / 100;
      }
      $vars[cfg.to || defaultName] = result;
      break;
    }

    case "SUBTRACT_FROM_VAR": {
      const subVal = Number(resolveExpr(cfg.expr, $vars)) || 0;
      $vars[cfg.name] = (Number($vars[cfg.name]) || 0) - subVal;
      break;
    }
    case "INCREMENT_VAR": {
      const incrBy = Number(resolveExpr(cfg.by ?? cfg.expr, $vars)) || Number(cfg.by) || 1;
      $vars[cfg.name] = (Number($vars[cfg.name]) || 0) + incrBy;
      break;
    }
    case "DECREMENT_VAR": {
      const decrBy = Number(resolveExpr(cfg.by ?? cfg.expr, $vars)) || Number(cfg.by) || 1;
      $vars[cfg.name] = (Number($vars[cfg.name]) || 0) - decrBy;
      break;
    }
    case "DIV_VAR": {
      const divVal = Number(resolveExpr(cfg.by, $vars));
      $vars[cfg.name] = divVal !== 0 ? Math.round(((Number($vars[cfg.name]) || 0) / divVal) * 100) / 100 : 0;
      break;
    }
    // Remainder, always 0..by-1 (a negative value wraps), so a day number can pick
    // one of N items in turn: ((day - 1) % N) + 1. by 0 leaves the var alone.
    case "MOD_VAR": {
      const modBy = Number(resolveExpr(cfg.by, $vars));
      if (!Number.isFinite(modBy) || modBy === 0) break;
      const v = Number($vars[cfg.name]) || 0;
      $vars[cfg.name] = ((v % modBy) + modBy) % modBy;
      break;
    }

    // ============================================================
    // Four CRUD verbs: FIND, CREATE, UPDATE, DELETE
    // ============================================================

    // ---- FIND: locate items by predicate ----
    // cfg: { over, predicate, multiple?: false, itemVar?, itemIdVar? }
    //
    // FIND owns its own iteration. `cfg.over` names a collection ($allOccurrences,
    // $allTemplates, $allFields, etc.). For each record in that collection, the
    // predicate is evaluated with `rule.left` interpreted as a record sub-path
    // (`label`, `fields.<fid>.value`, `_ancestors`) and `rule.right` resolved as
    // a regular expression against $vars. There is no `$item` namespace —
    // record-key paths are bare, and the editor's left-picker drills the
    // collection's record shape directly.
    // ============================================================
    // FIND_MODULE_OCCURRENCES — every occurrence of the chosen module(s)
    // cfg: { modules: [moduleId | $expr], over? (default $allOccurrences),
    //        resultVar? (default $moduleOccurrences), idsVar? }
    // Reads the module index — no record is tested. Always an array.
    // ============================================================
    case "FIND_MODULE_OCCURRENCES": {
      const list = resolveExpr(cfg.over || "$allOccurrences", $vars);
      const ids = resolveModuleIds(cfg.modules, $vars);
      const rows = (Array.isArray(list) && ids.length ? recordsOfModules(list, ids) : [])
        .filter((it) => it && !it.deleted && !it.meta?.isTemplate);
      $vars[cfg.resultVar || "$moduleOccurrences"] = rows;
      if (cfg.idsVar) $vars[cfg.idsVar] = rows.map((r) => r.id);
      break;
    }

    case "COUNT_BY": {
      // "How many rows point at each row" (user, 2026-10-31: counts on the boards you drill through — songs per album,
      // albums per artist, episodes per season …). ONE pass over the rows, counting each value of the link field
      // (`byField`; a list counts once per member), then every row that CARRIES the count field (`to`, bound on its
      // module) gets its count — 0 included — written only when it changed. A loop per parent would be
      // parents × children (1,679 artists × 9,261 songs).
      // cfg: byField (field id), to (field id), over (collection, default $allItems), ofModules (count only rows of
      // these modules), toModules (write only on rows of these modules), countVar (optional: the counts as { id: n }).
      const rows = resolveExpr(cfg.over || "$allItems", $vars);
      const list = Array.isArray(rows) ? rows : [];
      if (!cfg.byField || !cfg.to) break;
      // "Only occurrences of" these modules count (albums per artist must not count songs, which carry Artist too).
      const ofMods = resolveModuleIds(cfg.ofModules, $vars);
      const counted = ofMods.length ? recordsOfModules(list, ofMods) : list;
      const counts = new Map();
      for (const r of counted) {
        if (!r || r.deleted || r.meta?.isTemplate || r.meta?.feedSourceId) continue;
        const c = r.fields?.[cfg.byField];
        const v = c && typeof c === "object" && "value" in c ? c.value : c;
        for (const id of Array.isArray(v) ? v : [v]) if (typeof id === "string" && id) counts.set(id, (counts.get(id) || 0) + 1);
      }
      const bindsTo = (r) => (Array.isArray(r._boundFieldIds) ? r._boundFieldIds.includes(cfg.to)
        : (modulesById[r.moduleId]?.fieldBindings || []).some((b) => b.fieldId === cfg.to));
      // …and written only on rows of these modules (an artist and an album can both carry Song Count).
      const toMods = resolveModuleIds(cfg.toModules, $vars);
      const targets = toMods.length ? recordsOfModules(list, toMods) : list;
      for (const r of targets) {
        if (!r || r.deleted || r.meta?.isTemplate || r.meta?.feedSourceId || !bindsTo(r)) continue;
        const n = counts.get(r.id) || 0;
        const cur = r.fields?.[cfg.to];
        const curV = cur && typeof cur === "object" && "value" in cur ? cur.value : cur;
        if (Number(curV) === n && curV !== "" && curV != null) continue;
        updates.push({ _effect: "UPDATE_ITEM_FIELD", itemId: r.id, fieldId: cfg.to, value: n, subKind: "value" });
      }
      if (cfg.countVar) $vars[cfg.countVar] = Object.fromEntries(counts);
      break;
    }

    case "FIND": {
      const overExpr = cfg.over || "$allOccurrences";
      const itemList = Array.isArray(resolveExpr(overExpr, $vars))
        ? resolveExpr(overExpr, $vars)
        : [];

      const predicate = cfg.predicate;
      const matchItem = (record) => {
        if (!predicate || !Array.isArray(predicate.rules) || predicate.rules.length === 0) return true;
        return evalGroupAgainstRecord(predicate, record, $vars);
      };

      // A FIND whose WHOLE condition is `id IS <x>` is a lookup, not a scan.
      // `Project: Stamp Status From Column` does exactly that and cost 65-80ms
      // of EVERY instance create and move on the live grid — it walked all
      // 22,000 records to reach one (prod profile, 2026-09-19). Same collection,
      // same exclusions, same result shape: only the walk is skipped.
      const wantedId = singleIdEquals(predicate, $vars);
      // "Only occurrences of" these modules: read them from the module index
      // instead of testing every record; the conditions still apply on top.
      const ofModules = resolveModuleIds(cfg.ofModules, $vars);
      // A plain "<date field> SAME_DAY <day>" rule reads that day's records
      // from an index (built once per collection) instead of scanning them all.
      const onDay = sameDayRuleOf(predicate, $vars);
      let pool = ofModules.length ? recordsOfModules(itemList, ofModules) : itemList;
      if (onDay) pool = ofModules.length
        ? pool.filter((r) => recordsOnDaySet(itemList, onDay).has(r))
        : recordsOnDay(itemList, onDay.fieldId, onDay.day);
      // A plain "_ancestors HAS_ANCESTOR <id>" rule reads the records under that id from an index. The condition
      // still runs on every one of them, so this only narrows what is tested.
      const underId = wantedId == null ? hasAncestorRuleOf(predicate, $vars) : null;
      const under = underId != null ? recordsUnder(itemList, underId) : null;
      if (under) {
        if (pool === itemList) pool = under;
        else { const keep = new Set(under); pool = pool.filter((r) => keep.has(r)); }
      }
      // A plain "parentId IS <id>" rule reads that parent's records from an index (same narrowing).
      const parentIs = wantedId == null && Array.isArray(itemList) ? parentRuleOf(predicate, $vars) : null;
      if (parentIs != null) {
        const kids = recordsWithParent(itemList, parentIs);
        if (pool === itemList) pool = kids;
        else { const keep = new Set(kids); pool = pool.filter((r) => keep.has(r)); }
      }
      const usable = (it) => it && !it.deleted && !it.meta?.isTemplate;
      let candidates;
      if (wantedId != null) {
        const hit = idIndexFor(itemList).get(wantedId);
        // The early load pass: a row asked for by id that has not arrived yet (helpers/operationExecutor watchMisses).
        if (!hit && context?._earlyMisses && context._earlyOpId) context._earlyMisses.add(context._earlyOpId);
        const inPool = !ofModules.length || ofModules.includes(hit?.moduleId ?? hit?.templateId);
        candidates = (usable(hit) && inPool) ? [hit] : [];
      } else if (cfg.first === true) {
        // "First match only": stop at the first record that matches.
        const one = pool.find((it) => usable(it) && matchItem(it));
        candidates = one ? [one] : [];
      } else {
        candidates = pool.filter(usable).filter(matchItem);
      }

      // Task #30 follow-up — FIND auto-detects: returns the bare item when
      // there's exactly one match, the full array when there are multiple,
      // null when no matches. Authors that need an array-of-one for shape
      // consistency can set `cfg.multiple: true` to force-array.
      const forceArray = cfg.multiple === true;
      const result = forceArray
        ? candidates
        : (candidates.length > 1 ? candidates : (candidates[0] || null));
      if (cfg.itemVar) $vars[cfg.itemVar] = result;
      if (cfg.itemIdVar) {
        $vars[cfg.itemIdVar] = forceArray
          ? candidates.map(c => c.id)
          : (candidates.length > 1
              ? candidates.map(c => c.id)
              : (candidates[0]?.id ?? null));
      }
      break;
    }

    // ---- CREATE: mint template (idempotent on label) + instance ----
    // cfg: { name, role?, kind?, meta?, parent?, date?: { fieldId, value },
    //        fields?, textmap?, insertAtIndex?, itemIdVar?, itemVar? }
    case "CREATE": {
      // ── Multiple mode (task #30) ──────────────────────────────────────
      // When `cfg.multiple === true`, CREATE acts as bulk creator: it expects
      // `cfg.rows: [{name|label, fields?, meta?, itemIdVar?, itemVar?}]` and
      // creates one occurrence per row. Base cfg keys (role/kind/parent/...)
      // apply to every row; per-row fields/meta merge on top of base fields/
      // meta. Result var (if set) binds to the array of created ids.
      // Same-kind constraint per user direction — only label/fields/meta
      // vary per row.
      if (cfg.multiple === true) {
        const rows = Array.isArray(cfg.rows) ? cfg.rows : [];
        if (rows.length === 0) break;
        const { rows: _ignored, name: baseName, label: baseLabel, fields: baseFields, meta: baseMeta, multiple: _m, ...base } = cfg;
        const createdIds = [];
        for (const row of rows) {
          if (!row || typeof row !== "object") continue;
          const rowName = row.name ?? row.label ?? baseName ?? baseLabel;
          if (!rowName) continue;
          const rowCfg = {
            ...base,
            name: rowName,
            fields: { ...(baseFields || {}), ...(row.fields || {}) },
            meta:   { ...(baseMeta   || {}), ...(row.meta   || {}) },
            itemIdVar: row.itemIdVar || null,
            itemVar:   row.itemVar   || null,
          };
          const rowUpdates = executeActionItem("CREATE", rowCfg, $vars, context, transaction);
          if (Array.isArray(rowUpdates) && rowUpdates.length > 0) {
            updates.push(...rowUpdates);
            const created = rowUpdates.find(u => u?._effect === "CREATE_ITEM");
            if (created?.instance?.id) createdIds.push(created.instance.id);
          }
        }
        if (cfg.resultVar) $vars[cfg.resultVar] = createdIds;
        break;
      }

      // PLACE AN EXISTING MODULE (2026-10-25): `module` names a module that exists → the new occurrence is a
      // placement of it (a board's shared "Movie" module), no module is found by name or minted. `occurrenceLabel`
      // is the new occurrence's own name. (`label` is not used for it: on the server a CREATE's `label` already
      // means the module name — the share rules use it.) Absent or unknown module → the name path, unchanged.
      const placeModId = cfg.module != null && cfg.module !== "" ? resolveExpr(cfg.module, $vars) : null;
      const placeMod = typeof placeModId === "string" && placeModId
        ? (context.modulesById?.[placeModId] || (context.state?.modules || []).find((m) => m?.id === placeModId) || null)
        : null;
      const occLabelRaw = cfg.occurrenceLabel != null && cfg.occurrenceLabel !== "" ? resolveExpr(cfg.occurrenceLabel, $vars) : null;
      const occurrenceLabel = occLabelRaw == null || occLabelRaw === "" ? null : String(occLabelRaw);

      const name = placeMod ? (placeMod.label || placeMod.name || placeMod.id) : (resolveExpr(cfg.name, $vars) ?? cfg.name);
      if (!name) break;

      // Resolve $var references inside meta values so authors can write
      // `meta: { slotLabel: "$slot.label" }` and have it land as the
      // resolved string on the template.
      const resolvedMeta = cfg.meta && typeof cfg.meta === "object"
        ? Object.fromEntries(
            Object.entries(cfg.meta).map(([k, v]) => [k, resolveExpr(v, $vars) ?? v])
          )
        : null;

      const templateList = Array.isArray($vars.$allTemplates) ? $vars.$allTemplates : [];
      // `newModule` skips the find-by-name: a form button's "New <x>" named after something that already exists must
      // still be a new thing, not a placement of whatever module happens to share the name.
      const existingTemplate = placeMod || (cfg.newModule === true ? null
        : templateList.find(t => t && !t.trashed && (t.label === name || t.name === name)));

      // Attach fields: every fieldId addressed by cfg.fields is auto-bound to
      // the module, plus anything in cfg.attachFields (explicit attach without
      // a value). Newly-minted templates get them in fieldBindings up front;
      // pre-existing templates get them merged via UPDATE_MODULE so date-
      // stamping ops can guarantee the field renders without the user
      // manually binding it first.
      const fieldsMapIds = cfg.fields && typeof cfg.fields === "object"
        ? Object.keys(cfg.fields).filter(Boolean)
        : [];
      // `fieldsFrom`: a whole { fieldId: value } map from a variable — a form's `$form.fields`, which holds only the
      // inputs the user included (2026-10-28). Each non-empty entry is bound and set; cfg.fields wins on a clash.
      // A value may also be a stored cell ({ value, flow }).
      const fromMap = {};
      if (cfg.fieldsFrom) {
        const raw = resolveExpr(cfg.fieldsFrom, $vars);
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          for (const [fid, cell] of Object.entries(raw)) {
            if (!fid || fieldsMapIds.includes(fid)) continue;
            const v = cell && typeof cell === "object" && !Array.isArray(cell) && "value" in cell ? cell.value : cell;
            if (v == null || (typeof v === "string" && v.trim() === "") || (Array.isArray(v) && v.length === 0)) continue;
            fromMap[fid] = { value: v, flow: (cell && typeof cell === "object" && cell.flow) || "in" };
          }
        }
      }
      const attachFieldIds = Array.from(new Set([
        ...(Array.isArray(cfg.attachFields) ? cfg.attachFields.filter(Boolean) : []),
        ...fieldsMapIds,
        ...Object.keys(fromMap),
      ]));
      const hiddenMap = (cfg.fieldHidden && typeof cfg.fieldHidden === "object")
        ? cfg.fieldHidden
        : {};
      const buildBindings = (existing = []) => {
        const out = [...existing];
        for (const fid of attachFieldIds) {
          const idx = out.findIndex(b => b?.fieldId === fid);
          const explicit = Object.prototype.hasOwnProperty.call(hiddenMap, fid);
          const hidden = !!hiddenMap[fid];
          if (idx === -1) {
            out.push({ fieldId: fid, role: "input", order: out.length, ...(hidden ? { hidden: true } : {}) });
          } else if (explicit && (!!out[idx].hidden) !== hidden) {
            out[idx] = { ...out[idx], hidden: hidden ? true : undefined };
          }
        }
        return out;
      };

      let templateRecord = null;
      let templateId;
      if (existingTemplate) {
        templateId = existingTemplate.id;
        if (attachFieldIds.length) {
          const nextBindings = buildBindings(existingTemplate.fieldBindings || []);
          if (nextBindings.length !== (existingTemplate.fieldBindings || []).length) {
            updates.push({
              _effect: "UPDATE_MODULE",
              moduleId: templateId,
              patch: { fieldBindings: nextBindings },
            });
            // A placed module is the store's own object — never mutated here; the effect updates it.
            if (existingTemplate !== placeMod) existingTemplate.fieldBindings = nextBindings;
          }
        }
      } else {
        templateId = globalThis.crypto?.randomUUID?.() ?? String(Date.now());
        // `kind` is the sub-type WITHIN a role, and instance/panel have none
        // (2026-07-29). Defaulting every op-minted module to "doc" stamped an
        // inert kind on every instance a pipeline created — and because
        // getModuleTypeIcon resolves kind BEFORE role, those rows drew the wrong
        // icon. It also meant dropping an explicit kind from a CREATE (the alarm
        // op's kind:"list") only moved the value to "doc" rather than removing
        // it. An explicit cfg.kind is still honoured; container/page keep the
        // "doc" default byte-identically.
        const createdRole = cfg.role || "container";
        const createdKind = kindForNewModule(createdRole, cfg.kind);
        templateRecord = {
          id: templateId,
          name,
          label: name,
          role: createdRole,
          ...(createdKind ? { kind: createdKind } : {}),
          ...(resolvedMeta ? { meta: resolvedMeta } : {}),
          ...(attachFieldIds.length ? { fieldBindings: buildBindings() } : {}),
        };
        // Optimistic publish so subsequent FIND in same pipeline sees it
        if (Array.isArray($vars.$allTemplates)) {
          $vars.$allTemplates = [...$vars.$allTemplates, templateRecord];
        }
      }

      const instanceId = globalThis.crypto?.randomUUID?.() ?? String(Date.now() + 1);

      // Initial fields: cfg.fields map only. Date-typed writes are validated
      // against the field's type — if a resolveExpr leak produces a literal
      // string like "date" (the field name), the executor falls back to
      // $today instead of stamping the literal value (B20). No special-case
      // cfg.date branch — date is just another field, identified by its
      // field type via fieldsById.
      const isDateValue = (v) => {
        if (v == null) return false;
        if (v instanceof Date) return !isNaN(v.getTime());
        if (typeof v !== "string") return false;
        if (!/^\d{4}-\d{2}-\d{2}/.test(v)) return false;
        return !isNaN(new Date(v).getTime());
      };
      const fields = { ...fromMap };
      if (cfg.fields) {
        for (const [fid, expr] of Object.entries(cfg.fields)) {
          const v = resolveExpr(expr, $vars);
          if (v == null) continue;
          const ftype = fieldsById?.[fid]?.type;
          if (ftype === "date" && !isDateValue(v)) {
            // Literal-string leak (e.g. resolveExpr returned "date" because
            // the user typed the field name as a value). Fall back to $today
            // rather than write a non-date string into a date field.
            const fallback = resolveExpr("$today", $vars);
            if (fallback) fields[fid] = { value: fallback, flow: "in" };
            continue;
          }
          fields[fid] = { value: v, flow: "in" };
        }
      }

      // Resolve textmap (with optional fromTemplate substitution)
      let textmap = null;
      if (cfg.textmap) {
        if (typeof cfg.textmap === "object" && cfg.textmap.fromTemplate !== undefined) {
          const tokens = {};
          for (const [k, v] of Object.entries(cfg.textmap.tokens || {})) {
            tokens[k] = resolveExpr(v, $vars);
          }
          const updateRes = applyUpdate(
            "$item.textmap",
            { fromTemplate: resolveExpr(cfg.textmap.fromTemplate, $vars), tokens },
            { vars: { $item: { id: instanceId } }, occurrencesById }
          );
          textmap = updateRes.effects?.[0]?.textmap ?? null;
        } else {
          textmap = cfg.textmap;
        }
      }

      let parentId = resolveExpr(cfg.parent, $vars) ?? null;
      // FIND auto-returns an array on multi-match; coerce to first id so
      // Mongoose doesn't reject parentId as an Array.
      if (Array.isArray(parentId)) parentId = parentId[0] ?? null;

      // Per-occurrence filterOverride for the new instance. Each value is
      // resolved through resolveExpr so authors can write
      // `filterOverride: { [dateFieldId]: "$day" }` and have $day land as
      // the iteration's resolved date string. Without this, day-cols minted
      // by Build Schedule inherit the page's multi-day filter and end up
      // showing all the selected days' tasks instead of just their own.
      const filterOverride = cfg.filterOverride && typeof cfg.filterOverride === "object"
        ? Object.fromEntries(
            Object.entries(cfg.filterOverride).map(([k, v]) => {
              const rv = resolveExpr(v, $vars);
              return [k, rv === undefined ? v : rv];
            })
          )
        : null;

      // Compute the ancestor chain for the NEW instance from its parentId,
      // walking the existing parent chain in context.occurrencesById. Without
      // this, $allItems entries for just-CREATEd items have empty _ancestors,
      // so a same-pipeline FIND with `_ancestors HAS_ANCESTOR <pageId>` fails
      // to match them — the dedup check that's supposed to prevent re-creates
      // silently misses the new row. parentByChildId is rebuilt only at the
      // top of executePipeline, so we have to derive ancestors directly here.
      const newAncestors = [];
      if (parentId && context.occurrencesById) {
        const seen = new Set();
        let cur = parentId;
        let depth = 0;
        while (cur && !seen.has(cur) && depth++ < 12) {
          seen.add(cur);
          newAncestors.push(cur);
          const parentOcc = context.occurrencesById[cur];
          // Prefer the parent-by-child reverse map (from .occurrences[]); fall
          // back to .parentId. Mirrors executePipeline's ancestorsFor.
          let next = null;
          if (context._parentByChildId) next = context._parentByChildId[cur];
          if (!next && parentOcc) next = parentOcc.parentId || null;
          cur = next;
        }
      }

      // The identity signature rides on the in-pipeline copies too, so a later
      // FIND by signature in the same sweep (a builder asking "does this day
      // already have its section?") sees the row this step just made.
      const identitySignature = cfg.identitySignature
        ? (resolveExpr(cfg.identitySignature, $vars) ?? cfg.identitySignature)
        : null;

      const instance = {
        id: instanceId,
        moduleId: templateId,
        parentId,
        fields,
        textmap,
        ...(identitySignature ? { identitySignature } : {}),
        ...(filterOverride ? { filterOverride } : {}),
        meta: { createdByOperation: true },
        _ancestors: newAncestors,
      };

      // Optimistic publish into the built-in collections so subsequent FIND
      // steps in the same pipeline see the new instance. $allItems and
      // $allOccurrences are runtime aliases — keep them in sync. The role-
      // filtered slices ($allContainers/$allPages/$allInstances) get the new
      // instance too if its role matches.
      if (Array.isArray($vars.$allItems)) {
        $vars.$allItems = [...$vars.$allItems, instance];
      }
      if (Array.isArray($vars.$allOccurrences)) {
        $vars.$allOccurrences = [...$vars.$allOccurrences, instance];
      }
      const newRole = placeMod?.role || cfg.role || "container";
      if (occurrenceLabel) instance.label = occurrenceLabel;
      if (newRole === "container" && Array.isArray($vars.$allContainers)) {
        $vars.$allContainers = [...$vars.$allContainers, instance];
      } else if (newRole === "panel" && Array.isArray($vars.$allPanels)) {
        $vars.$allPanels = [...$vars.$allPanels, instance];
      } else if (newRole === "page" && Array.isArray($vars.$allPages)) {
        $vars.$allPages = [...$vars.$allPages, instance];
      } else if (newRole === "instance" && Array.isArray($vars.$allInstances)) {
        $vars.$allInstances = [...$vars.$allInstances, instance];
      }

      // Also patch the context's occurrencesById overlay so nested RUN_OPERATION
      // callees — which build their own fresh $vars from `context.occurrencesById`
      // — see the just-created instance. Without this, an op that CREATEs an
      // item then RUN_OPERATIONs into a child op causes the child's FIND
      // idempotency checks to miss the new item and re-CREATE it on every
      // recursion level (capped at 4 → up to 4 dupes per call chain). The
      // overlay is the in-batch `liveOccs` from runMatchingOperations; mutating
      // it is its intended use.
      if (context.occurrencesById && typeof context.occurrencesById === "object") {
        context.occurrencesById[instanceId] = {
          id: instanceId,
          moduleId: templateId,
          // The role rides on the row: its module is not in the callee's
          // modulesById yet, and a row with no role is in no $allContainers /
          // $allPages slice — so a RUN_OPERATION callee could not FIND it.
          role: newRole,
          ...(placeMod?.kind ? { kind: placeMod.kind } : {}),
          ...(occurrenceLabel ? { label: occurrenceLabel } : {}),
          parentId,
          fields,
          textmap,
          ...(identitySignature ? { identitySignature } : {}),
          ...(filterOverride ? { filterOverride } : {}),
          meta: { createdByOperation: true },
          occurrences: [],
        };
        // Append the new instance to the parent's occurrences[] in the overlay
        // so the next executePipeline rebuild of parentByChildId picks up the
        // linkage. Without this, recursive RUN_OPERATION chains (e.g. tracker
        // → seed → tracker) compute empty _ancestors for the new rows, fail
        // their HAS_ANCESTOR dedup, and re-CREATE the same items at every
        // recursion level — the schedule duplicates a user sees on completion
        // / drag-to-schedule. Spread the parent so we don't mutate the cached
        // localOccsById entry; the overlay is per-call.
        if (parentId && context.occurrencesById[parentId]) {
          const parent = context.occurrencesById[parentId];
          if (!(parent.occurrences || []).includes(instanceId)) {
            context.occurrencesById[parentId] = {
              ...parent,
              occurrences: [...(parent.occurrences || []), instanceId],
            };
          }
        }
        // Keep the parent-by-child reverse map in sync if the executor passed
        // one in. Same reason as above — recursive callees rebuild ancestors
        // from parentByChildId; if it's stale, HAS_ANCESTOR misses.
        if (context._parentByChildId && parentId) {
          context._parentByChildId[instanceId] = parentId;
        }
        // Mint the new template into context.state.modules too, so the next
        // CREATE's existingTemplate lookup finds it instead of minting yet
        // another fresh module with a different id.
        if (templateRecord && context.state && Array.isArray(context.state.modules)) {
          context.state.modules = [...context.state.modules, templateRecord];
        }
      }

      if (cfg.itemIdVar) $vars[cfg.itemIdVar] = instanceId;
      if (cfg.itemVar) $vars[cfg.itemVar] = instance;

      // ── THE CALLER MAY DECLARE THIS NODE UNIQUE UNDER ITS PARENT ────────
      //
      // Mirrors `rootSignature` on APPLY_TEMPLATE, and for the same reason:
      // a pipeline guards its create with a FIND over the client's OWN
      // payload, and when a create has not persisted before the next sweep
      // builds its payload that FIND correctly sees nothing and creates a
      // second one. A pipeline cannot defend against that, because its input
      // IS the payload — only the server knows what exists.
      //
      // Naming a signature ON A CREATE *is* declaring it to be this node's
      // identity here, so `signatureUnique` follows from it rather than being
      // a second key to remember. It rides in META, not at the top level:
      // `meta` is Mixed, and an undeclared top-level key is stripped by
      // Mongoose strict mode — the class that left `Operation.priority` inert
      // for months.
      //
      // A create that declares nothing is byte-identical to before.
      updates.push({
        _effect: "CREATE_ITEM",
        // A placed module rides as the template with `templateExists`, so the effect stamps its role/kind on the
        // occurrence and mints nothing.
        template: placeMod ? { id: placeMod.id, role: placeMod.role, kind: placeMod.kind, label: placeMod.label } : templateRecord,
        ...(placeMod ? { templateExists: true } : {}),
        instance: {
          id: instanceId,
          templateId,
          ...(occurrenceLabel ? { label: occurrenceLabel } : {}),
          parentId,
          fields,
          textmap,
          ...(identitySignature ? { identitySignature, meta: { signatureUnique: true } } : {}),
          ...(filterOverride ? { filterOverride } : {}),
          insertAtIndex: typeof cfg.insertAtIndex === "number" ? cfg.insertAtIndex : null,
        },
      });
      break;
    }

    // ---- COPY_LINK: mint a new occurrence sharing module + linkedGroupId ----
    // cfg: { sourceId, parent?, insertAtIndex?, fields?, copyFields? (default
    //        true), linkedGroupVar?, itemIdVar?, itemVar? }
    //
    // Distinct from CREATE (mints a fresh template + independent occurrence)
    // and from a deep copy (would mint a new module). The copy and the source
    // share both `moduleId` and `linkedGroupId`. The server's update_occurrence
    // handler (server/socketHandlers/occurrences.js:91-124) propagates field +
    // textmap writes bidirectionally across all occurrences sharing a
    // linkedGroupId, so completing one marks the source AND every other copy.
    //
    // If the source has no linkedGroupId yet, we mint one and emit an
    // UPDATE_OCCURRENCE for the source so the next field write on either
    // side triggers the linked-group fan-out at occurrences.js:92.
    //
    // RECURSION (added 2026-05-15): when the source has children, each child
    // is recursively COPY_LINKed too — pairwise, so source.occurrences[i] is
    // linked to copy.occurrences[i] via its own per-child linkedGroupId.
    // Server propagates fields/textmap across each pair independently. This
    // means structural copies of a doc/container subtree stay in sync at every
    // level (mark a sub-textblock done in one copy → ticks in all copies).
    // cfg.fields applies ONLY to the root clone; recursing into children with
    // the same stamp would overwrite their own per-child field values. Same
    // for cfg.itemIdVar / cfg.itemVar / cfg.linkedGroupVar / cfg.parent /
    // cfg.insertAtIndex — root only.
    case "COPY_LINK": {
      const sourceId = resolveExpr(cfg.sourceId, $vars);
      if (!sourceId) break;

      // Migration mode: when cfg.targetId points at an existing occurrence,
      // we just LINK the two via shared linkedGroupId — no new occurrence is
      // created. Used when an un-linked sibling exists from before COPY_LINK
      // was rolled out (or a pre-COPY_LINK seed run); subsequent Build Day
      // sweeps detect it via the existing-copy FIND and call back here with
      // targetId set to retroactively join them. Server's update_occurrence
      // linked-group fan-out (occurrences.js:91) then propagates writes
      // bidirectionally as if the copy had been COPY_LINKed from the start.
      // Shallow only — children of the target aren't pairwise-walked here
      // (use a fresh COPY_LINK to get recursive linking on freshly-cloned
      // subtrees). Acceptable for the canonical migration case (leaf todo
      // already swept into Due as a leaf copy).
      const migrationTargetId = resolveExpr(cfg.targetId, $vars);
      if (migrationTargetId) {
        const findOcc = (id) =>
          (context.occurrencesById && context.occurrencesById[id])
          || (Array.isArray($vars.$allItems) && $vars.$allItems.find(o => o?.id === id))
          || (Array.isArray($vars.$allOccurrences) && $vars.$allOccurrences.find(o => o?.id === id))
          || null;
        const src = findOcc(sourceId);
        const tgt = findOcc(migrationTargetId);
        if (!src || !tgt) break;

        let linkedGroupId = src.linkedGroupId || tgt.linkedGroupId || null;
        const sourceNeedsUpdate = !src.linkedGroupId || src.linkedGroupId !== linkedGroupId;
        const targetNeedsUpdate = !tgt.linkedGroupId || tgt.linkedGroupId !== linkedGroupId;
        if (!linkedGroupId) {
          // Deterministic — same derivation as the fresh-clone path so a
          // migration link and a fresh COPY_LINK of the same source converge
          // on one group id (see the long note in the fresh path below).
          linkedGroupId = `lg-${src.id}`;
        }

        // Mirror onto in-pipeline overlay so subsequent steps + later sweeps
        // in the same pipeline see the freshly-linked state.
        if (context.occurrencesById?.[sourceId]) {
          context.occurrencesById[sourceId] = { ...context.occurrencesById[sourceId], linkedGroupId };
        }
        if (context.occurrencesById?.[migrationTargetId]) {
          context.occurrencesById[migrationTargetId] = { ...context.occurrencesById[migrationTargetId], linkedGroupId };
        }
        if (Array.isArray($vars.$allItems)) {
          $vars.$allItems = $vars.$allItems.map(o =>
            o && (o.id === sourceId || o.id === migrationTargetId) ? { ...o, linkedGroupId } : o
          );
        }
        if (Array.isArray($vars.$allOccurrences)) {
          $vars.$allOccurrences = $vars.$allOccurrences.map(o =>
            o && (o.id === sourceId || o.id === migrationTargetId) ? { ...o, linkedGroupId } : o
          );
        }

        if (sourceNeedsUpdate) {
          updates.push({ _effect: "UPDATE_OCCURRENCE", occurrence: { id: sourceId, linkedGroupId } });
        }
        if (targetNeedsUpdate) {
          updates.push({ _effect: "UPDATE_OCCURRENCE", occurrence: { id: migrationTargetId, linkedGroupId } });
        }

        if (cfg.linkedGroupVar) $vars[cfg.linkedGroupVar] = linkedGroupId;
        if (cfg.itemIdVar) $vars[cfg.itemIdVar] = migrationTargetId;
        break;
      }

      // Date-typed value validation, identical to CREATE (B20 fix).
      const isDateValue = (v) => {
        if (v == null) return false;
        if (v instanceof Date) return !isNaN(v.getTime());
        if (typeof v !== "string") return false;
        if (!/^\d{4}-\d{2}-\d{2}/.test(v)) return false;
        return !isNaN(new Date(v).getTime());
      };

      // Source can be in either context.occurrencesById (live overlay,
      // includes same-pipeline CREATEs) or $vars.$allItems (executor's
      // enriched snapshot built once at executePipeline start). Prefer the
      // overlay since it sees in-flight mutations.
      const findSource = (id) =>
        (context.occurrencesById && context.occurrencesById[id])
        || (Array.isArray($vars.$allItems) && $vars.$allItems.find(o => o?.id === id))
        || (Array.isArray($vars.$allOccurrences) && $vars.$allOccurrences.find(o => o?.id === id))
        || null;

      // Recursive helper. Mints a new link-id per source occurrence (reuses
      // existing where present), recurses into children, and emits the
      // CREATE_ITEM with the children's ids inlined so the parent is
      // created with its `occurrences[]` set in one shot (avoids the
      // bindSocketToStore parent.occurrences[] race — same pattern as
      // APPLY_TEMPLATE clone). seen + depth cap protect against any cycle
      // a malformed source subtree could introduce.
      const seen = new Set();
      const linkOne = (src, targetParentId, isRoot, depth) => {
        if (!src || seen.has(src.id) || depth > 24) return null;
        seen.add(src.id);
        const srcMod = src.moduleId || src.templateId;
        if (!srcMod) return null;

        // Reuse or mint the linkedGroupId (see `joinGroup` below: the placements that join it are written back).
        // The minted id is DETERMINISTIC (`lg-<sourceOccId>`), not random:
        // Build Day fires several times per load (onLoad + the filter-bootstrap
        // onFilterChange), and across separate op runs in one batch the
        // source's freshly-minted link isn't always visible in the frozen
        // snapshot. A random id would diverge — source ends up in one group,
        // the swept copy (or a duplicate copy) in another — and the server's
        // linkedGroupId fan-out never matches, so completing one never ticks
        // the other. Deriving the id from the stable source occ id makes every
        // COPY_LINK of the same source converge on one group, idempotently.
        // cfg.linked === false → "shared-module copy" mode: new occurrence
        // reuses the source's module but carries NO linkedGroupId. Field
        // writes don't fan out across the group. Use when you want a fresh
        // independent placement (e.g. per-day routine instance) that still
        // benefits from a shared module label/bindings.
        //
        // A COPY OF A COPY IS A COPY OF THE ORIGINAL (user, 2026-12-17: "they should be part of the shared link group
        // that has the original (unless deleted)"). `orig` follows `meta.copyLinkSource` back to the first placement
        // that still exists; the new copy names it as its source and joins ITS group. Duration Copies copied the
        // start slot's copy, so 333 copies named a copy and 315 sat outside the original's group.
        const orig = (() => {
          let cur = src; const seen = new Set([src.id]);
          while (cur?.meta?.copyLinkSource && !seen.has(cur.meta.copyLinkSource)) {
            const next = findSource(cur.meta.copyLinkSource);
            if (!next) break;
            seen.add(next.id); cur = next;
          }
          return cur;
        })();
        const linkSiblings = cfg.linked !== false;
        let linkedGroupId = linkSiblings ? (orig.linkedGroupId || src.linkedGroupId || null) : null;
        if (linkSiblings && !linkedGroupId) linkedGroupId = `lg-${orig.id}`;
        // Every placement in the chain that is not yet in the group joins it (the original first).
        const joinGroup = linkSiblings ? [orig, src].filter((o, i, a) => a.indexOf(o) === i && o.linkedGroupId !== linkedGroupId) : [];
        for (const o of joinGroup) {
          if (context.occurrencesById && context.occurrencesById[o.id]) {
            context.occurrencesById[o.id] = { ...context.occurrencesById[o.id], linkedGroupId };
          }
          if (Array.isArray($vars.$allItems)) {
            $vars.$allItems = $vars.$allItems.map(x => (x && x.id === o.id ? { ...x, linkedGroupId } : x));
          }
          if (Array.isArray($vars.$allOccurrences)) {
            $vars.$allOccurrences = $vars.$allOccurrences.map(x => (x && x.id === o.id ? { ...x, linkedGroupId } : x));
          }
        }

        // Initial fields: optional copy from source. cfg.fields applies to
        // ROOT only (recursing it into children would clobber per-child
        // values — typical caller intent is "stamp date on the root copy").
        const fields = cfg.copyFields !== false ? { ...(src.fields || {}) } : {};
        // Values this copy must not carry (a Duration a time tracker would count twice).
        if (isRoot && Array.isArray(cfg.omitFields)) for (const fid of cfg.omitFields) delete fields[fid];
        // A copy's own field visibility, e.g. to hide the pill of a field it left behind.
        const rootVisibility = isRoot && cfg.fieldVisibility ? resolveExpr(cfg.fieldVisibility, $vars) || null : null;
        if (isRoot && cfg.fields && typeof cfg.fields === "object") {
          for (const [fid, expr] of Object.entries(cfg.fields)) {
            const v = resolveExpr(expr, $vars);
            if (v == null) continue;
            const ftype = fieldsById?.[fid]?.type;
            if (ftype === "date" && !isDateValue(v)) {
              const fallback = resolveExpr("$today", $vars);
              if (fallback) fields[fid] = { value: fallback, flow: "in" };
              continue;
            }
            fields[fid] = { value: v, flow: "in" };
          }
        }

        // filterOverride applies to ROOT only — typical caller intent is
        // "this clone has its own per-day filter; descendants inherit".
        let rootFilterOverride = null;
        if (isRoot && cfg.filterOverride && typeof cfg.filterOverride === "object") {
          rootFilterOverride = {};
          for (const [fid, expr] of Object.entries(cfg.filterOverride)) {
            const v = resolveExpr(expr, $vars);
            if (v != null) rootFilterOverride[fid] = v;
          }
        }

        const newId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

        // Recurse into children FIRST so we can inline their ids into our
        // CREATE_ITEM emit. Each child's own linkedGroupId pairs that child
        // with src.occurrences[i] independently. cfg.recursive === false
        // skips the walk (root-only clone — useful when the caller wants
        // to add a per-day instance set manually).
        const childIds = [];
        if (cfg.recursive !== false) {
          for (const childOccId of (src.occurrences || [])) {
            const childSrc = findSource(childOccId);
            if (!childSrc) continue;
            const childResult = linkOne(childSrc, newId, false, depth + 1);
            if (childResult?.newId) childIds.push(childResult.newId);
          }
        }

        // _ancestors walk — chain logic identical to CREATE.
        const newAncestors = [];
        if (targetParentId && context.occurrencesById) {
          const ancSeen = new Set();
          let cur = targetParentId;
          let walkDepth = 0;
          while (cur && !ancSeen.has(cur) && walkDepth++ < 12) {
            ancSeen.add(cur);
            newAncestors.push(cur);
            const parentOcc = context.occurrencesById[cur];
            let next = null;
            if (context._parentByChildId) next = context._parentByChildId[cur];
            if (!next && parentOcc) next = parentOcc.parentId || null;
            cur = next;
          }
        }

        const tpl = Array.isArray($vars.$allTemplates)
          ? $vars.$allTemplates.find(t => t && t.id === srcMod)
          : null;
        const role = tpl?.role || src.role || "instance";
        // Root may override its label via cfg.label (resolveExpr supports
        // template interpolation, e.g. "Schedule - ${dateLong:$day}").
        // Children inherit from source.
        const rootLabelOverride = isRoot && cfg.label != null
          ? resolveExpr(cfg.label, $vars)
          : null;
        const label = rootLabelOverride ?? src.label ?? tpl?.label ?? tpl?.name ?? null;

        // Root may seed meta atomically at create time via cfg.meta (leaves
        // deep-resolved). Used by Canvas: Build to stamp meta.x/y on the new
        // card in the SAME create — a follow-up `UPDATE $copy.meta.x` raced the
        // create (the update targeted an occurrence the server hadn't persisted
        // yet) and silently dropped the position, so every card piled at the
        // same spot.
        const rootMeta = isRoot && cfg.meta && typeof cfg.meta === "object"
          ? deepResolveExpr(cfg.meta, $vars)
          : null;
        const rootSignature = isRoot && cfg.identitySignature ? resolveExpr(cfg.identitySignature, $vars) || null : null;
        const baseMeta = { ...carriedPlacementMeta(src), createdByOperation: true, copyLinkSource: orig.id, ...(rootMeta || {}),
          ...(rootSignature ? { signatureUnique: true } : {}) };

        const stub = {
          id: newId,
          moduleId: srcMod,
          parentId: targetParentId,
          fields,
          linkedGroupId,
          role,
          label,
          meta: { ...baseMeta },
          _ancestors: newAncestors,
          occurrences: childIds,
          ...(rootFilterOverride ? { filterOverride: rootFilterOverride } : {}),
          ...(rootVisibility ? { fieldVisibility: rootVisibility } : {}),
        };

        // Optimistic publish so subsequent same-pipeline FINDs see the clone.
        if (Array.isArray($vars.$allItems)) $vars.$allItems = [...$vars.$allItems, stub];
        if (Array.isArray($vars.$allOccurrences)) $vars.$allOccurrences = [...$vars.$allOccurrences, stub];
        if (role === "instance" && Array.isArray($vars.$allInstances)) $vars.$allInstances = [...$vars.$allInstances, stub];
        else if (role === "container" && Array.isArray($vars.$allContainers)) $vars.$allContainers = [...$vars.$allContainers, stub];
        else if (role === "page" && Array.isArray($vars.$allPages)) $vars.$allPages = [...$vars.$allPages, stub];
        else if (role === "panel" && Array.isArray($vars.$allPanels)) $vars.$allPanels = [...$vars.$allPanels, stub];

        if (context.occurrencesById && typeof context.occurrencesById === "object") {
          context.occurrencesById[newId] = {
            id: newId,
            moduleId: srcMod,
            parentId: targetParentId,
            fields,
            linkedGroupId,
            ...((rootLabelOverride ?? src.label) ? { label: rootLabelOverride ?? src.label } : {}),
            meta: { ...baseMeta },
            occurrences: childIds,
            ...(rootFilterOverride ? { filterOverride: rootFilterOverride } : {}),
            ...(rootVisibility ? { fieldVisibility: rootVisibility } : {}),
          };
          if (targetParentId && context.occurrencesById[targetParentId]) {
            const parent = context.occurrencesById[targetParentId];
            if (!(parent.occurrences || []).includes(newId)) {
              context.occurrencesById[targetParentId] = {
                ...parent,
                occurrences: [...(parent.occurrences || []), newId],
              };
            }
          }
          if (context._parentByChildId && targetParentId) {
            context._parentByChildId[newId] = targetParentId;
          }
        }

        // CREATE_ITEM with template:null (reusing source's module) +
        // linkedGroupId on the instance. occurrences[] inlined so the parent
        // is created with its child list — bindSocketToStore.CREATE_ITEM
        // honors `inst.occurrences` (May 13 templates v2 wiring).
        updates.push({
          _effect: "CREATE_ITEM",
          template: null,
          instance: {
            id: newId,
            templateId: srcMod,
            parentId: targetParentId,
            fields,
            linkedGroupId,
            occurrences: childIds,
            ...(rootVisibility ? { fieldVisibility: rootVisibility } : {}),
            // The copy shows the source's notes (helpers/carriedBody) — a copy with children keeps its own body.
            ...carriedBody(src, { copiesChildren: childIds.length > 0 }),
            // Persist a discoverable "this is a copy of <src.id>" marker
            // so idempotency FINDs in op pipelines can match on
            // `meta.copyLinkSource IS $sourceId` directly — without
            // requiring the op author to know the `lg-<id>` linkedGroupId
            // derivation rule. The local stub already carries this in
            // memory; including it in the CREATE_ITEM instance pushes it
            // through to bindSocketToStore's create_occurrence emit so
            // it persists to Mongo. `baseMeta` also folds in any cfg.meta
            // (e.g. Canvas: Build's x/y) so position is set atomically at
            // create time instead of via a racy follow-up UPDATE.
            meta: { ...baseMeta },
            // The copy keeps the source PLACEMENT's own name ("Clean hotel room"), not only the shared module's
            // ("Clean") — a copy-link of a renamed row must read the same as it (2026-10-28).
            ...((rootLabelOverride ?? src.label) ? { label: rootLabelOverride ?? src.label } : {}),
            ...(rootFilterOverride ? { filterOverride: rootFilterOverride } : {}),
            ...(isRoot && typeof cfg.insertAtIndex === "number" ? { insertAtIndex: cfg.insertAtIndex } : {}),
            // A root signature is this copy's identity under its parent (CREATE's rule): the server refuses a second
            // one there, so two tabs running the same sweep cannot both place it.
            ...(rootSignature ? { identitySignature: rootSignature } : {}),
          },
        });

        // If we minted a new linkedGroupId on this source, persist it onto
        // the SOURCE so the server's update_occurrence handler reads it on
        // the next write and fans out to every occurrence in the group.
        for (const o of joinGroup) {
          updates.push({
            _effect: "UPDATE_OCCURRENCE",
            occurrence: { id: o.id, linkedGroupId },
          });
        }

        return { newId, linkedGroupId };
      };

      const root = findSource(sourceId);
      if (!root || !(root.moduleId || root.templateId)) break;
      let rootParentId = resolveExpr(cfg.parent, $vars) ?? null;
      // FIND auto-returns an array when multiple records match; pick the
      // first id so Mongoose doesn't reject parentId as an Array.
      if (Array.isArray(rootParentId)) rootParentId = rootParentId[0] ?? null;
      const result = linkOne(root, rootParentId, true, 0);
      if (!result) break;

      if (cfg.itemIdVar) $vars[cfg.itemIdVar] = result.newId;
      if (cfg.itemVar) {
        $vars[cfg.itemVar] = (context.occurrencesById && context.occurrencesById[result.newId]) || null;
      }
      if (cfg.linkedGroupVar) $vars[cfg.linkedGroupVar] = result.linkedGroupId;

      break;
    }

    // ---- UPDATE: route writes by path through applyUpdate ----
    // cfg: { path, value }
    // path supports `${$varName}` interpolation so authors can address per-item
    // display keys: `$display.<fieldId>.${$goalId}`.
    case "UPDATE": {
      if (!cfg.path) break;
      const path = typeof cfg.path === "string" && cfg.path.includes("${")
        ? cfg.path.replace(/\$\{([^}]+)\}/g, (_, inner) => {
            const resolved = resolveExpr(inner.trim(), $vars);
            return resolved != null ? String(resolved) : "";
          })
        : cfg.path;
      let value;
      // Object-shaped value (e.g. textmap fromTemplate). Resolve nested exprs.
      if (cfg.value !== null && typeof cfg.value === "object" && !Array.isArray(cfg.value) && cfg.value.fromTemplate !== undefined) {
        const tokens = {};
        for (const [k, v] of Object.entries(cfg.value.tokens || {})) {
          tokens[k] = resolveExpr(v, $vars);
        }
        value = {
          fromTemplate: resolveExpr(cfg.value.fromTemplate, $vars),
          tokens,
        };
      } else if (cfg.value !== null && typeof cfg.value === "object") {
        // Object OR array value (e.g. embed-cell doc JSON, table column-def
        // array). Deep-resolve so `$var` string leaves substitute while
        // structure + literal node types are preserved. (Was: objects passed
        // through verbatim and arrays hit resolveExpr as-a-whole, both
        // storing literal "$cellOcc" strings — the Phase-D blocker.)
        value = deepResolveExpr(cfg.value, $vars);
      } else {
        value = resolveExpr(cfg.value, $vars);
      }
      const result = applyUpdate(path, value, { vars: $vars, occurrencesById });
      if (result.varWrites) Object.assign($vars, result.varWrites);
      if (Array.isArray(result.effects)) updates.push(...result.effects);
      break;
    }

    // ---- DELETE: remove an item ----
    // cfg: { itemIdExpr } OR { multiple: true, ids | idsExpr }
    case "DELETE": {
      if (cfg.multiple === true) {
        const raw = cfg.ids ?? resolveExpr(cfg.idsExpr, $vars);
        const ids = Array.isArray(raw) ? raw : [];
        for (const id of ids) {
          if (!id) continue;
          updates.push({ _effect: "DELETE_ITEM", itemId: id });
        }
        break;
      }
      const itemId = resolveExpr(cfg.itemIdExpr, $vars);
      if (itemId) updates.push({ _effect: "DELETE_ITEM", itemId });
      break;
    }

    case "NOTIFY": {
      // cfg: { message, sound?, duration? } — message resolves $vars; sound
      // rings the synthesized alarm (the Alarms tab's "alarm" type); duration
      // overrides the default toast lifetime (alarms linger, reminders less).
      const message = resolveExpr(cfg.message, $vars);
      if (message) toast(message, "duration" in cfg ? { duration: cfg.duration } : {});
      // Alarm-type NOTIFY (sound) rings PERSISTENTLY until the user stops/snoozes
      // it (a real alarm) — surfaced by the toolbar AlarmDropdown. Reminders
      // (no sound) just toast.
      if (cfg.sound) startAlarmRing({ label: message || "Alarm" });
      break;
    }

    case "SHOW_VALUE": {
      // Publish a computed result. It is ALWAYS staged for the caller —
      //   1. The /api/v1/operations/:id/run bridge surfaces every
      //      SHOW_VALUE effect under `vars` in the JSON response (see
      //      bindSocketToStore.js onRunOpForApi).
      //   2. The OperationLogPanel renders them as "result" rows.
      // — and, when the config names a target field, it is ALSO published as
      // that field's display value.
      //
      // THE TARGET FIELD IS WHY THIS BRANCH EXISTS. `ui/actionTree.js` calls
      // this action "Display → field / Write computed value to a display
      // field", the builder's editor offers a field picker (`targetFieldId`)
      // plus an expression (`sourceExpr`), and OperationLogPanel renders both
      // — but this branch used to read only `{ name, value }`, so every
      // operation authored through the UI staged `{ $result, undefined }` and
      // wrote nothing. Measured on prod 2026-09-21: a tracker whose loop
      // reached 3 left `computedValues` empty. A mis-keyed config does not
      // fail closed.
      //
      // cfg: { targetFieldId?, targetItemId?, sourceExpr | value, name? }
      const rawName = cfg.name || "$result";
      const name = String(rawName).startsWith("$") ? String(rawName) : `$${rawName}`;
      const value = resolveExpr(cfg.sourceExpr !== undefined ? cfg.sourceExpr : cfg.value, $vars);
      updates.push({ _effect: "SHOW_VALUE", name, value });
      if (cfg.targetFieldId) {
        // itemId null is deliberate and is what the field-only editor can
        // express: masterReducer keys computedValues by `fieldId` alone when
        // no occurrence is named, so every binding of the field renders it.
        updates.push({
          _effect: "UPDATE_DISPLAY_VALUE",
          fieldId: cfg.targetFieldId,
          itemId: resolveExpr(cfg.targetItemId, $vars) || null,
          value,
        });
      }
      break;
    }

    case "GET_USER_INPUT": {
      // Suspend sentinel — executeSteps detects this, captures the remaining
      // steps as a continuation, and dispatches the request to
      // operationsBridge.requestUserInput. When the user submits, the
      // continuation resumes with the answer placed at $vars[resultVar]
      // (default "$userInput"). Downstream steps can resolveExpr against it
      // for chained question flows.
      //
      // cfg:
      //   question      — string with $var interpolation ("How long? $foo")
      //   inputType     — "text" | "number" | "select" | "boolean" | "date"
      //   options       — array of {value,label} or strings (for select)
      //   defaultValue  — initial value in the modal
      //   resultVar     — name of the $var to bind on resume (default "$userInput")
      //   title         — optional modal title
      const question = resolveExpr(cfg.question, $vars);
      const defaultValue = resolveExpr(cfg.defaultValue, $vars);
      const options = Array.isArray(cfg.options)
        ? cfg.options.map((o) => (typeof o === "string" ? { value: o, label: o } : o))
        : null;
      return [{
        _suspend: true,
        request: {
          question: question == null ? "" : String(question),
          inputType: cfg.inputType || "text",
          options,
          defaultValue,
          title: cfg.title || null,
        },
        resultVar: cfg.resultVar || "$userInput",
      }];
    }

    case "ASK_FORM": {
      // One window, several answers (2026-10-25). Suspends like GET_USER_INPUT; the request carries `form: true` and
      // the items (defaults resolved here, a field item's grid field attached with its options resolved against the
      // pressed occurrence). On submit `_handleSuspend` binds { values, fields } at resultVar (default "$form").
      // cfg: { title, submitLabel, items: [{ key, label, fieldId?, type?, options?, required?, default?, help? }] }
      const fieldsMap = context.fieldsById || {};
      const host = $vars.$trigger?.occurrence?.id
        ? (context.occurrencesById?.[$vars.$trigger.occurrence.id] || $vars.$trigger.occurrence)
        : null;
      const items = [];
      for (const raw of Array.isArray(cfg.items) ? cfg.items : []) {
        if (!raw?.key) continue;
        const item = { ...raw };
        if (raw.fieldId) {
          let field = fieldsMap[raw.fieldId];
          if (!field || field.trashed) {
            console.warn(`[ASK_FORM] item "${raw.key}" names field ${raw.fieldId}, which no longer exists — left out of the form.`);
            continue;
          }
          if (field.type === "select" || field.type === "occurrence") {
            let resolved = { options: [], totalMatched: 0 };
            try {
              resolved = resolveOptions(field, {
                occurrencesById: context.occurrencesById || {}, modulesById: context.modulesById || {},
                fieldsById: fieldsMap, foldersById: context.foldersById || {},
              }, host) || resolved;
            } catch { /* a pool that cannot resolve shows no choices, never a crash */ }
            field = { ...field, meta: { ...field.meta, _resolvedOptions: resolved.options, _totalMatched: resolved.totalMatched } };
          }
          item.field = field;
          if (!item.label) item.label = field.name;
        }
        if (raw.default !== undefined && raw.default !== "") item.default = resolveExpr(raw.default, $vars);
        if (Array.isArray(raw.options)) {
          item.options = raw.options.map((o) => (typeof o === "string" ? { value: o, label: o } : o));
        }
        items.push(item);
      }
      return [{
        _suspend: true,
        request: {
          form: true,
          title: cfg.title ? String(resolveExpr(cfg.title, $vars) ?? "") : "",
          submitLabel: cfg.submitLabel || "Submit",
          items,
        },
        resultVar: cfg.resultVar || "$form",
      }];
    }

    case "CALL_API": {
      // Outbound HTTP from a pipeline. Per docs/api-plan.md §2. Suspends
      // the pipeline (same _suspend pattern GET_USER_INPUT uses), the
      // executor's _handleSuspend awaits the response, then resumes with
      // the parsed body bound to `cfg.responseVar` (default "$apiResponse").
      //
      // cfg:
      //   url            — request URL ($var interpolation supported)
      //   method         — GET / POST / PUT / PATCH / DELETE (default GET)
      //   headers        — object; values resolved through $vars
      //   body           — object → JSON.stringify; string → sent as-is
      //   query          — object → URL-encoded query string
      //   timeoutMs      — default 10000, max 60000
      //   responseVar    — pipeline var to bind on resume (default "$apiResponse")
      //   onError        — "fail" (default; abort pipeline) | "continue" (bind error to errorVar and proceed)
      //   errorVar       — var to bind the error to when onError === "continue" (default "$apiError")
      //
      // Slice 1 lives in the browser. Phase 3 moves it to a server-side
      // executor for secrets + cross-origin.
      const url = resolveExpr(cfg.url, $vars);
      if (!url) break;
      const method = String(resolveExpr(cfg.method || "GET", $vars) || "GET").toUpperCase();
      const headers = deepResolveExpr(cfg.headers || {}, $vars);
      const query = deepResolveExpr(cfg.query || {}, $vars);
      const body = cfg.body != null ? deepResolveExpr(cfg.body, $vars) : null;
      const timeoutMs = Math.min(60000, Math.max(1000, Number(cfg.timeoutMs) || 10000));
      const responseVar = cfg.responseVar || "$apiResponse";
      const onError = cfg.onError === "continue" ? "continue" : "fail";
      const errorVar = cfg.errorVar || "$apiError";

      const finalUrl = (() => {
        const qs = Object.entries(query)
          .filter(([, v]) => v !== undefined && v !== null)
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(typeof v === "object" ? JSON.stringify(v) : String(v))}`)
          .join("&");
        if (!qs) return String(url);
        return String(url) + (String(url).includes("?") ? "&" : "?") + qs;
      })();

      const init = { method, headers: { ...headers } };
      // The app's OWN routes authenticate the session (2026-09-24: uploads and
      // imports stopped trusting a userId in the body). A same-site URL gets the
      // signed-in Bearer unless the op set its own Authorization. Never another
      // origin: a token handed to a third-party URL is a token leaked.
      if (isSameSiteUrl(finalUrl) && !Object.keys(init.headers).some((k) => k.toLowerCase() === "authorization")) {
        Object.assign(init.headers, sessionHeaders());
      }
      if (body != null && method !== "GET") {
        init.body = typeof body === "string" ? body : JSON.stringify(body);
        if (typeof body !== "string" && !init.headers["Content-Type"]) {
          init.headers["Content-Type"] = "application/json";
        }
      }

      // Suspend sentinel — executor sees this and re-enters with the
      // resolved value. The Promise this returns is awaited by
      // _handleSuspend's `ask(last.request)` chain.
      return [{
        _suspend: true,
        _callApi: true,
        request: {
          fetch: (() => {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), timeoutMs);
            return fetch(finalUrl, { ...init, signal: ctrl.signal })
              .then(async (res) => {
                clearTimeout(timer);
                const contentType = res.headers.get("content-type") || "";
                const parsed = contentType.includes("application/json")
                  ? await res.json().catch(() => null)
                  : await res.text();
                if (!res.ok) {
                  if (onError === "continue") {
                    return { __apiError: true, status: res.status, body: parsed };
                  }
                  throw new Error(`CALL_API ${method} ${finalUrl} → ${res.status}`);
                }
                return parsed;
              })
              .catch((err) => {
                clearTimeout(timer);
                if (onError === "continue") {
                  return { __apiError: true, status: 0, message: String(err?.message || err) };
                }
                throw err;
              });
          })(),
        },
        resultVar: responseVar,
        errorVar,
        onError,
      }];
    }

    case "READ_FILE": {
      // The text of a file (helpers/bookText): a pdf or an e-book, optionally cut between two markers.
      // cfg: file (an occurrence — the file itself, or a row whose Files hold one — or its id),
      //      from / to (text or /regex/), page (1-based, when there is no `from`), maxChars,
      //      resultVar (default "$fileText") bound to { text, found }.
      const ref = resolveExpr(cfg.file, $vars);
      const fileId = ref && typeof ref === "object" ? ref.id : ref;
      const occ = fileId ? occurrencesById[fileId] : null;
      const mod = occ ? modulesById[occ.moduleId] : (fileId ? modulesById[fileId] : null);
      let src = mod?.fileRef ? resolveFileRef(mod.fileRef) : null;
      let kind = mod?.kind || null;
      if ((!src || (kind !== "pdf" && kind !== "ebook")) && occ) {
        const book = filesOf(occ, { occurrencesById, modulesById, fieldsById })
          .find((f) => f.src && (f.kind === "pdf" || f.kind === "ebook"));
        if (book) { src = book.src; kind = book.kind; }
      }
      // A file REFERENCE (a "gdrive:…" ref, a url, an uploads path) is read directly with `cfg.kind`:
      // a book row's file arrives in the deferred half of a load, after the load-time ops run.
      if (!src && !occ && !mod && typeof fileId === "string" && /[:/]/.test(fileId)) {
        src = resolveFileRef(fileId);
        kind = (cfg.kind ? String(resolveExpr(cfg.kind, $vars) || "") : "") || (/\.pdf$/i.test(fileId) ? "pdf" : "ebook");
      }
      const resultVar = cfg.resultVar || "$fileText";
      if (!src || (kind !== "pdf" && kind !== "ebook")) {
        $vars[resultVar] = { text: "", found: false, error: "not a readable file" };
        break;
      }
      const interp = (v) => (v == null || v === "" ? null : String(resolveExpr(v, $vars) ?? ""));
      const pageVal = cfg.page != null && cfg.page !== "" ? Number(resolveExpr(cfg.page, $vars)) : null;
      return [{
        _suspend: true,
        _readFile: true,
        request: { src, kind, from: interp(cfg.from), to: interp(cfg.to), page: pageVal, maxChars: Number(cfg.maxChars) || 20000 },
        resultVar,
        errorVar: cfg.errorVar || "$fileError",
        onError: cfg.onError === "fail" ? "fail" : "continue",
      }];
    }

    case "IMPORT_HTML":
    case "IMPORT_MARKDOWN": {
      // Pipe arbitrary HTML or markdown through the server-side
      // importer (server/services/markdownImporter.js, fronted by the
      // `import_text` socket handler) and bind the resulting root
      // occurrence id to a $var so downstream steps can MOVE / UPDATE
      // against the imported subtree.
      //
      // cfg (both actions):
      //   html OR markdown — the source content ($var interpolation supported)
      //   parentExpr       — destination parent occurrence id ($expr)
      //                       null/missing → server creates as a top-level
      //                       grid-level entity
      //   title            — root container label (default "Imported")
      //   htmlOpts         — { keepImages, keepTables, keepFigures, stripClasses }
      //                       only consumed when format === "html"
      //   timeoutMs        — Promise timeout, default 60s, max 120s
      //   resultVar        — $var to bind { rootOccurrenceId, stats, detectedFormat }
      //                       on resume (default "$importResult")
      //   errorVar         — $var to bind the error to when onError === "continue"
      //                       (default "$importError")
      //   onError          — "fail" (default) | "continue"
      //
      // Reuses the executor's _callApi suspend path (any ready Promise
      // attached via request.fetch) — see operationExecutor._handleSuspend.
      const format = type === "IMPORT_HTML" ? "html" : "markdown";
      const content = resolveExpr(format === "html" ? cfg.html : cfg.markdown, $vars);
      if (!content) break;
      const parentId = cfg.parentExpr ? resolveExpr(cfg.parentExpr, $vars) : null;
      const title = cfg.title ? resolveExpr(cfg.title, $vars) : "Imported";
      const htmlOpts = format === "html" ? (deepResolveExpr(cfg.htmlOpts || {}, $vars) || {}) : {};
      const timeoutMs = Math.min(120000, Math.max(1000, Number(cfg.timeoutMs) || 60000));
      const resultVar = cfg.resultVar || "$importResult";
      const errorVar = cfg.errorVar || "$importError";
      const onError = cfg.onError === "continue" ? "continue" : "fail";

      // Suspend sentinel — executor's _handleSuspend detects `_importText`
      // and invokes operationsBridge.importText with this request shape.
      return [{
        _suspend: true,
        _importText: true,
        // shape: "magic" (sections / textblocks / lists — what the Magic view shows) or "reader" (one
        // textblock). embed: a doc parent draws its text, so the root is embedded there too.
        request: {
          content: String(content), format, parentId, title, htmlOpts, timeoutMs,
          shape: cfg.shape === "reader" ? "reader" : "magic",
          embed: cfg.embed !== false && cfg.embed !== "false",
          // An operation's import of the same content into the same place is made once, however many runs reach it
          // (server utils/importDedupe — the day page's readings were landing 2-3 times).
          dedupe: true,
        },
        resultVar,
        errorVar,
        onError,
      }];
    }

    case "AGGREGATE": {
      const occurrences = Object.values(occurrencesById);
      let allValues = [];
      if (Array.isArray(cfg.allowedFields) && cfg.allowedFields.length > 0) {
        for (const af of cfg.allowedFields) {
          allValues.push(...extractFieldValuesFiltered(occurrences, af.fieldId, {
            flowFilter: af.flowFilter || cfg.flowFilter || "any",
            timeFilter: cfg.timeFilter,
            state,
          }));
        }
      } else if (cfg.fieldId) {
        allValues = extractFieldValuesFiltered(occurrences, cfg.fieldId, {
          flowFilter: cfg.flowFilter || "any",
          timeFilter: cfg.timeFilter,
          state,
        });
      }
      const result = applyAggregation(allValues, cfg.aggregation);
      if (cfg.targetFieldId) {
        const target = cfg.targetValue != null
          ? { value: Number(cfg.targetValue), period: cfg.targetPeriod || "daily" }
          : null;
        updates.push({ fieldId: cfg.targetFieldId, value: result, target });
      }
      break;
    }

    case "INCREMENT_FIELD": {
      if (cfg.targetFieldId) {
        const amount = parseFloat(cfg.amount ?? 1);
        if (!isNaN(amount)) updates.push({ fieldId: cfg.targetFieldId, _increment: amount });
      }
      break;
    }

    case "MARK_COMPLETE": {
      if (cfg.completedFieldId) {
        updates.push({ fieldId: cfg.completedFieldId, value: cfg.markValue !== false });
      }
      break;
    }

    // ---- SET_FIELD_VALUE: write one field on one named occurrence ----
    //
    // This action has been in the picker, in the builder (a full editor:
    // occurrence, field, value, flow) and in `operationIntrospection` since
    // long before it ran — and the executor had NO case for it, so every step
    // built with it was a silent no-op. Found 2026-08-18 by building a tracker
    // on it and watching the tile stay at 0.
    //
    // It emits the SAME `UPDATE_ITEM_FIELD` effect shape `applyUpdate` produces
    // for `$var.fields.<id>.value`, so there is one downstream apply path
    // rather than a second one to keep in step. It also mirrors UPDATE's
    // refusal of a non-record binding: a FIND that matched several rows binds
    // an ARRAY, and quietly writing to the first (or to all) is exactly the
    // ambiguity that made UPDATE throw. Two actions that resolve the same
    // binding differently is a trap; failing the same way is the contract.
    //
    // cfg: { occurrenceIdExpr?, fieldId, valueExpr | value, flow? }
    case "SET_FIELD_VALUE": {
      if (!cfg.fieldId) break;
      const target = resolveExpr(cfg.occurrenceIdExpr || "$trigger.occurrenceId", $vars);
      const setItemId = singleOccurrenceId(target, "SET_FIELD_VALUE", cfg.occurrenceIdExpr);
      if (!setItemId) break;
      const setValue = cfg.valueExpr !== undefined
        ? resolveExpr(cfg.valueExpr, $vars)
        : (cfg.value !== null && typeof cfg.value === "object"
            ? deepResolveExpr(cfg.value, $vars)
            : resolveExpr(cfg.value, $vars));
      updates.push({ _effect: "UPDATE_ITEM_FIELD", itemId: setItemId, fieldId: cfg.fieldId, value: setValue, subKind: "value" });
      // Flow is written ONLY when the step names one. The value effect keeps
      // whatever flow the cell already had (`prev.flow || "in"`), so an absent
      // `flow` must not silently reset a value the user marked as an expense.
      if (cfg.flow) {
        updates.push({ _effect: "UPDATE_ITEM_FIELD", itemId: setItemId, fieldId: cfg.fieldId, value: cfg.flow, subKind: "flow" });
      }
      break;
    }

    // Other CRUD effects — dispatched + emitted by bindSocketToStore after execution

    case "MOVE_OCCURRENCE": {
      // ONE destination. A FIND that matched several records binds an array
      // (every day column has a "9:00am" slot); moving into an array wrote a
      // parentId no occurrence has. Refused by name, like ADD_CHILD.
      const toContainerId = singleOccurrenceId(cfg.toContainerId || resolveExpr(cfg.toContainerIdExpr, $vars), "MOVE_OCCURRENCE", cfg.toContainerIdExpr || "toContainerId");
      if (!toContainerId) break;
      // Multiple mode (task #30) — `cfg.multiple === true` expects an
      // `cfg.ids: string[]` array (or `cfg.idsExpr` resolving to one).
      if (cfg.multiple === true) {
        const raw = cfg.ids ?? resolveExpr(cfg.idsExpr, $vars);
        const ids = Array.isArray(raw) ? raw : [];
        for (const id of ids) {
          if (!id) continue;
          updates.push({ _effect: "MOVE_OCCURRENCE", occurrenceId: id, toContainerId });
        }
        break;
      }
      const occId = singleOccurrenceId(resolveExpr(cfg.occurrenceIdExpr || "$trigger.occurrenceId", $vars), "MOVE_OCCURRENCE", cfg.occurrenceIdExpr || "$trigger.occurrenceId");
      if (occId) {
        updates.push({ _effect: "MOVE_OCCURRENCE", occurrenceId: occId, toContainerId });
      }
      break;
    }

    case "REMOVE_OCCURRENCE": {
      if (cfg.multiple === true) {
        const raw = cfg.ids ?? resolveExpr(cfg.idsExpr, $vars);
        const ids = Array.isArray(raw) ? raw : [];
        for (const id of ids) {
          if (!id) continue;
          updates.push({ _effect: "REMOVE_OCCURRENCE", occurrenceId: id });
        }
        break;
      }
      const occId = resolveExpr(cfg.occurrenceIdExpr || "$trigger.occurrenceId", $vars);
      if (occId) updates.push({ _effect: "REMOVE_OCCURRENCE", occurrenceId: occId });
      break;
    }

    case "CREATE_OCCURRENCE": {
      if (cfg.instanceId && cfg.containerId) {
        updates.push({ _effect: "CREATE_OCCURRENCE", instanceId: cfg.instanceId, containerId: cfg.containerId, fields: cfg.fields || {} });
      }
      break;
    }

    // ---- ADD_CHILD: append childId to a parent occurrence's occurrences[] ----
    // cfg: { parentId, childId } (both exprs). Pure occurrences[] append — does
    // NOT touch the child's parentId, so the child can live in a folder (tree)
    // AND be listed by a panel occurrence as an inactive tab (the Notes-page
    // pattern). Idempotent: skips when already present. Reuses the existing
    // UPDATE_OCCURRENCE effect; optimistically patches the in-pipeline overlay.
    case "ADD_CHILD": {
      const parentId = singleOccurrenceId(resolveExpr(cfg.parentId, $vars), "ADD_CHILD", cfg.parentId);
      const childId = singleOccurrenceId(resolveExpr(cfg.childId, $vars), "ADD_CHILD", cfg.childId);
      if (!parentId || !childId) break;
      const parentOcc =
        (context.occurrencesById && context.occurrencesById[parentId])
        || (Array.isArray($vars.$allOccurrences) && $vars.$allOccurrences.find(o => o?.id === parentId))
        || null;
      const existing = Array.isArray(parentOcc?.occurrences) ? parentOcc.occurrences : [];
      if (existing.includes(childId)) break;
      const next = [...existing, childId];
      if (context.occurrencesById && context.occurrencesById[parentId]) {
        // The store's own object: REPLACE it, never mutate React state in place.
        const storeObj = context.occurrencesById[parentId];
        context.occurrencesById[parentId] = { ...storeObj, occurrences: next };
        // …but a FIND bound the READ-MODEL copy (`enrichOne` spreads each
        // occurrence into a new object), and that copy is what `$col` holds. Point
        // its list at the new array too, or a later step in this run still reads
        // the old one. Reassigned, never pushed: its array IS the store's.
        // Skipped if the entry is the store object itself.
        const readModel = Array.isArray($vars.$allOccurrences)
          && $vars.$allOccurrences.find((o) => o?.id === parentId);
        if (readModel && readModel !== storeObj) readModel.occurrences = next;
      } else if (parentOcc) {
        // A parent found only in $vars is a clone this pipeline minted (a day
        // column APPLY_TEMPLATE built a few steps earlier). It is pipeline-owned,
        // and every variable a FIND bound to it holds THIS object — so it is
        // grown IN PLACE, the reasoning `stampCloneAncestors` records for the
        // same stubs. Replacing it left `$col.occurrences` stale: `Day Page:
        // Build` listed the Emotions Wheel under a fresh column, then built the
        // textmap by looping `$col.occurrences` without it (2026-09-19).
        //
        // PUSH, never reassign: the clone's CREATE_ITEM payload holds the SAME
        // `childIds` array as the stub. Reassigning left the create carrying
        // only the template's children, and when the create landed after this
        // step's UPDATE_OCCURRENCE it reset the list — tomorrow's column lost
        // the wheel AND the Todo (2026-09-19, second report). Growing the shared
        // array makes the create itself carry them, so write order stops mattering.
        if (Array.isArray(parentOcc.occurrences)) parentOcc.occurrences.push(childId);
        else parentOcc.occurrences = next;
      }
      // `occurrencesBase`: the list this step started from, so the server adds
      // exactly this child and keeps any sibling it never saw (server
      // mergeChildListWithBase).
      updates.push({ _effect: "UPDATE_OCCURRENCE", occurrence: { id: parentId, occurrences: next }, occurrencesBase: next.filter((id) => id !== childId) });
      break;
    }

    // ---- LINK_OCCURRENCE_TO_PARENT: re-home an occurrence ----
    //
    // The second silent no-op found on 2026-08-18: offered in the picker
    // ("Reparent an existing occurrence"), analysed by introspection, with an
    // effect handler waiting for it — and no executor case, so the step did
    // nothing.
    //
    // It is NOT a duplicate of ADD_CHILD, and the difference is the whole
    // reason both exist. ADD_CHILD only LISTS a child in a parent's
    // `occurrences[]`, leaving `parentId` alone — that is what multi-parenting
    // needs (one slot shared across day columns). This one MOVES the child:
    // it emits `UPDATE_ITEM_PARENT`, which unlists it from its old parent,
    // sets `parentId`, and lists it under the new one. Listing without
    // parenting is the created-but-unlinked class this repo has repaired from
    // five directions; emitting the one effect that does all three is what
    // keeps this action from minting a sixth.
    //
    // cfg: { parentId, childId } — the same two keys ADD_CHILD takes, so
    // switching a step between them needs no re-configuring.
    case "LINK_OCCURRENCE_TO_PARENT": {
      const linkChild = resolveExpr(cfg.childId ?? cfg.occurrenceId, $vars);
      const linkParent = resolveExpr(cfg.parentId ?? cfg.parentOccurrenceId, $vars);
      const linkChildId = linkChild && typeof linkChild === "object" ? linkChild.id : linkChild;
      const linkParentId = linkParent && typeof linkParent === "object" ? linkParent.id : linkParent;
      if (!linkChildId || !linkParentId || linkChildId === linkParentId) break;
      updates.push({ _effect: "UPDATE_ITEM_PARENT", itemId: linkChildId, toParentId: linkParentId });
      break;
    }

    // ---- SLOTS_COVERED / IS_DUE_ON: the two placement DECISIONS, as actions ----
    //
    // Both are thin wrappers over pure, separately-tested helpers
    // (`slotSpan.js` / `dueSpan.js`). They exist as ACTIONS rather than as
    // predicate rules for one reason: the rules would have to re-express the
    // decision in JSON, and a stored pipeline that re-implements a tested
    // helper is two sources of truth that drift the first time either changes.
    // The pipeline asks the question; the helper owns the answer.
    //
    // Neither writes anything. They bind a var, and the pipeline decides what
    // to do with it — placement stays the caller's, which is what lets the same
    // answer drive an ADD_CHILD today and something else later.

    // cfg: { start, duration, slotLabels, to? }
    //   start       — the appointment's Time Slot value ("2:00pm")
    //   duration    — its Duration, in minutes
    //   slotLabels  — the day's OWN slot labels, in order
    //   to          — var receiving the covered labels (default $slotsCovered)
    //
    // The labels come from the caller rather than being generated here for the
    // same reason `slotsCovered` takes them: regenerating the day would be a
    // second definition of it that could disagree with the one the grid uses.
    // cfg: { when, day, to? } — the schedule SLOTS a when value lands in on that day ("9:00am", floored to the
    // half hour), one per time; an all-day value yields []. The Schedule field's placing op loops over it.
    case "WHEN_SLOTS": {
      const w = resolveExpr(cfg.when, $vars);
      const day = resolveExpr(cfg.day, $vars);
      $vars[cfg.to || "$whenSlots"] = [...new Set(whenTimesOnDay(w, day).map(slotLabelFor).filter(Boolean))];
      break;
    }

    // cfg: { time, to? } — the half-hour schedule slot ("8:00pm") a moment falls in: an ISO date-time read in this
    // browser's zone, or a clock string. A bare date / empty value gives "" (no time of day — file it as all-day).
    // cfg: { start, minutes, to? } — a clock time plus a duration as a short range: "9:00am" + 360 → "9am-3pm"
    // (no duration → "9am"). Used by "Work Shifts: Hours" (user, 2026-11-16: "list like 9am-3pm").
    case "TIME_RANGE": {
      $vars[cfg.to || "$timeRange"] = timeRangeLabel(resolveExpr(cfg.start, $vars), resolveExpr(cfg.minutes, $vars));
      break;
    }

    case "TIME_SLOT": {
      $vars[cfg.to || "$timeSlot"] = slotOfMoment(resolveExpr(cfg.time, $vars)) || "";
      break;
    }

    case "SLOTS_COVERED": {
      const start = resolveExpr(cfg.start, $vars);
      const duration = resolveExpr(cfg.duration, $vars);
      const labels = resolveExpr(cfg.slotLabels, $vars);
      $vars[cfg.to || "$slotsCovered"] = slotsCovered(
        start,
        duration,
        Array.isArray(labels) ? labels : [],
      );
      break;
    }

    // cfg: { due, completedOn?, from?, day, to? }
    //   to — var receiving the BOOLEAN (default $isDue)
    //
    // A boolean rather than a day list because the caller is already looping
    // days (it has to be — each day column is built separately), so asking per
    // day keeps the pipeline's shape and the helper's shape the same.
    case "IS_DUE_ON": {
      const task = {
        due: resolveExpr(cfg.due, $vars),
        completedOn: cfg.completedOn ? resolveExpr(cfg.completedOn, $vars) : null,
        from: cfg.from ? resolveExpr(cfg.from, $vars) : null,
      };
      $vars[cfg.to || "$isDue"] = isDueOn(task, resolveExpr(cfg.day, $vars));
      break;
    }

    // ---- REMOVE_CHILD: drop childId from a parent occurrence's occurrences[] ----
    // cfg: { parentId, childId } (both exprs). The exact inverse of ADD_CHILD:
    // it UNLINKS, it does not delete. That distinction is the whole point —
    // a child listed here is usually MULTI-PARENTED (the day page's Todo and
    // its completed tasks are the Schedule's own occurrences), so reaching for
    // REMOVE_OCCURRENCE to tidy a list would delete the user's task out of the
    // Schedule as well. Idempotent: a no-op when the child isn't listed.
    case "REMOVE_CHILD": {
      const parentId = singleOccurrenceId(resolveExpr(cfg.parentId, $vars), "REMOVE_CHILD", cfg.parentId);
      const childId = singleOccurrenceId(resolveExpr(cfg.childId, $vars), "REMOVE_CHILD", cfg.childId);
      if (!parentId || !childId) break;
      const parentOcc =
        (context.occurrencesById && context.occurrencesById[parentId])
        || (Array.isArray($vars.$allOccurrences) && $vars.$allOccurrences.find(o => o?.id === parentId))
        || null;
      const existing = Array.isArray(parentOcc?.occurrences) ? parentOcc.occurrences : [];
      if (!existing.includes(childId)) break;
      const next = existing.filter(id => id !== childId);
      if (context.occurrencesById && context.occurrencesById[parentId]) {
        context.occurrencesById[parentId] = { ...context.occurrencesById[parentId], occurrences: next };
      }
      updates.push({ _effect: "UPDATE_OCCURRENCE", occurrence: { id: parentId, occurrences: next }, occurrencesBase: existing });
      break;
    }

    case "UPDATE_MODULE": {
      const modId = resolveExpr(cfg.moduleId || cfg.moduleIdExpr || "$trigger.moduleId", $vars);
      let patch = cfg.patch;
      if (!patch && cfg.patchJson) {
        try { patch = JSON.parse(cfg.patchJson); } catch { patch = null; }
      }
      // attachFields = [fieldId, ...] — merged into the module's fieldBindings
      // so the renderer shows the field after this op runs. cfg.fieldHidden
      // toggles per-binding visibility on the merged result.
      const attachIds = Array.isArray(cfg.attachFields) ? cfg.attachFields.filter(Boolean) : [];
      const hiddenMap = (cfg.fieldHidden && typeof cfg.fieldHidden === "object") ? cfg.fieldHidden : {};
      if (modId && (attachIds.length || Object.keys(hiddenMap).length)) {
        const mod = modulesById[modId];
        const existing = mod?.fieldBindings || patch?.fieldBindings || [];
        let changed = false;
        const next = existing.map(b => {
          const hidden = !!hiddenMap[b?.fieldId];
          if (b && b.hidden !== hidden) {
            changed = true;
            return { ...b, hidden: hidden ? true : undefined };
          }
          return b;
        });
        for (const fid of attachIds) {
          if (!next.some(b => b?.fieldId === fid)) {
            const hidden = !!hiddenMap[fid];
            next.push({ fieldId: fid, role: "input", order: next.length, ...(hidden ? { hidden: true } : {}) });
            changed = true;
          }
        }
        if (changed) {
          patch = { ...(patch || {}), fieldBindings: next };
        }
      }
      if (modId && patch) updates.push({ _effect: "UPDATE_MODULE", moduleId: modId, patch });
      break;
    }

    // ---- DATE_DIFF: compute days until/since a date field, per occurrence or globally ----
    case "DATE_DIFF": {
      const { dateFieldId, targetFieldId, perOccurrence = true } = cfg;
      if (!dateFieldId || !targetFieldId) break;
      const today = new Date(); today.setHours(0, 0, 0, 0);
      if (perOccurrence) {
        // Write daysUntilDue to each occurrence that has the date field set
        for (const occ of Object.values(occurrencesById)) {
          const fv = occ.fields?.[dateFieldId];
          if (!fv) continue;
          const dateVal = fv.value !== undefined ? fv.value : fv;
          if (!dateVal) continue;
          const dueDate = parseLocalDate(dateVal);   // a date-only value is a LOCAL day, not UTC midnight
          if (!dueDate || isNaN(dueDate.getTime())) continue;
          dueDate.setHours(0, 0, 0, 0);
          const diffDays = Math.ceil((dueDate - today) / (1000 * 60 * 60 * 24));
          updates.push({ fieldId: targetFieldId, occurrenceId: occ.id, value: diffDays });
        }
      } else {
        // Single value: closest upcoming due date (positive = future, negative = past)
        let minDiff = null;
        for (const occ of Object.values(occurrencesById)) {
          const fv = occ.fields?.[dateFieldId];
          if (!fv) continue;
          const dateVal = fv.value !== undefined ? fv.value : fv;
          if (!dateVal) continue;
          const dueDate = parseLocalDate(dateVal);   // a date-only value is a LOCAL day, not UTC midnight
          if (!dueDate || isNaN(dueDate.getTime())) continue;
          dueDate.setHours(0, 0, 0, 0);
          const diffDays = Math.ceil((dueDate - today) / (1000 * 60 * 60 * 24));
          if (diffDays >= 0 && (minDiff === null || diffDays < minDiff)) minDiff = diffDays;
        }
        if (minDiff !== null) updates.push({ fieldId: targetFieldId, value: minDiff });
      }
      break;
    }

    // ---- DATE_ADD: add an amount of time to a base date ----
    // cfg: {
    //   base?: expr        — base date (default "$today"). ISO string, Date, or $expr.
    //   amount?: expr      — number of units to add (default 1).
    //   unit?: "day"|"week"|"month"|"year"  — default "day". Can be an expr.
    //   setDay?: expr      — optional. For month/year units: snap day-of-month BEFORE adding.
    //                          For week units: snap forward to that day-of-week (1=Mon..7=Sun).
    //   advanceUntil?: expr — optional date expr. While result <= advanceUntil, keep adding.
    //                          Lets a single step roll a cycle anchor to the next future date.
    //   resultVar?: string  — bind the resulting ISO date to $vars[resultVar].
    //   targetFieldId?: string         — also emit a field write effect.
    //   targetOccurrenceIdExpr?: expr  — required with targetFieldId.
    // ---- DATE_FORMAT: format an ISO date into a human-readable string ----
    // cfg: { date, format?, to? }
    //   date    — ISO date string or $expr resolving to one
    //   format  — token string. Supported tokens (subset of CLDR):
    //               yyyy   four-digit year (2026)
    //               yy     two-digit year (26)
    //               MMMM   full month name (May)
    //               MMM    abbreviated month (May)
    //               MM     two-digit month (05)
    //               M      month number (5)
    //               dd     two-digit day (07)
    //               d      day number (7)
    //               EEEE   full weekday (Monday)
    //               EEE    abbreviated weekday (Mon)
    //             Default: "EEE MMM d" → "Mon May 5"
    //   to      — destination var, default $formatted
    case "DATE_FORMAT": {
      const raw = resolveExpr(cfg.date, $vars);
      if (!raw) {
        $vars[cfg.to || "$formatted"] = "";
        break;
      }
      // Parse `YYYY-MM-DD` as LOCAL midnight (not UTC) so a date-only
      // string doesn't slide a day back in negative-UTC timezones.
      let d;
      if (typeof raw === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw)) {
        const [y, m, day] = raw.split("-").map(Number);
        d = new Date(y, m - 1, day);
      } else {
        d = new Date(raw);
      }
      if (Number.isNaN(d.getTime())) {
        $vars[cfg.to || "$formatted"] = String(raw);
        break;
      }
      const format = String(resolveExpr(cfg.format, $vars) ?? "EEE MMM d");
      const MONTHS_LONG = ["January","February","March","April","May","June","July","August","September","October","November","December"];
      const MONTHS_SHORT = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
      const WEEKDAYS_LONG = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
      const WEEKDAYS_SHORT = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
      const pad2 = (n) => String(n).padStart(2, "0");
      // Two-pass token replacement using sentinels to prevent shorter
      // tokens (M / d) from matching letters inside already-substituted
      // month / weekday names (e.g. "May" contains 'M' / 'a' / 'y').
      const SENT = "\x01"; // non-printing placeholder
      const subs = [
        { tok: /yyyy/g, val: String(d.getFullYear()) },
        { tok: /yy/g,   val: pad2(d.getFullYear() % 100) },
        { tok: /MMMM/g, val: MONTHS_LONG[d.getMonth()] },
        { tok: /MMM/g,  val: MONTHS_SHORT[d.getMonth()] },
        { tok: /MM/g,   val: pad2(d.getMonth() + 1) },
        { tok: /M/g,    val: String(d.getMonth() + 1) },
        { tok: /dd/g,   val: pad2(d.getDate()) },
        { tok: /d/g,    val: String(d.getDate()) },
        { tok: /EEEE/g, val: WEEKDAYS_LONG[d.getDay()] },
        { tok: /EEE/g,  val: WEEKDAYS_SHORT[d.getDay()] },
        // Day of the year, 1..366 (date-fns "D").
        { tok: /D/g,    val: String(Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(d.getFullYear(), 0, 1)) / 86400000) + 1) },
      ];
      // Pass 1: replace each token with a sentinel-wrapped index.
      let out = format;
      for (let i = 0; i < subs.length; i++) {
        out = out.replace(subs[i].tok, `${SENT}${i}${SENT}`);
      }
      // Pass 2: swap sentinels for the real values. No further token regex
      // can match a value's letters because they're sealed off by sentinels.
      out = out.replace(new RegExp(`${SENT}(\\d+)${SENT}`, "g"), (_, idx) => subs[Number(idx)].val);
      $vars[cfg.to || "$formatted"] = out;
      break;
    }

    case "DATE_ADD": {
      const baseRaw = resolveExpr(cfg.base ?? "$today", $vars);
      if (!baseRaw) break;
      const result = new Date(baseRaw);
      if (isNaN(result.getTime())) break;
      result.setHours(12, 0, 0, 0);

      const amount = Number(resolveExpr(cfg.amount ?? 1, $vars));
      if (!Number.isFinite(amount)) break;
      const unit = String(resolveExpr(cfg.unit ?? "day", $vars) ?? "day");

      const setDay = cfg.setDay !== undefined ? Number(resolveExpr(cfg.setDay, $vars)) : NaN;
      if (Number.isFinite(setDay) && (unit === "month" || unit === "year")) {
        result.setDate(setDay);
      } else if (Number.isFinite(setDay) && unit === "week") {
        // 1=Mon..7=Sun -> JS getDay (0=Sun..6=Sat) normalized to Mon=0..Sun=6
        const targetDow = ((setDay - 1) % 7 + 7) % 7;
        const currentDow = (result.getDay() + 6) % 7;
        result.setDate(result.getDate() + ((targetDow - currentDow + 7) % 7));
      }

      const advance = (d) => {
        if (unit === "day")        d.setDate(d.getDate() + amount);
        else if (unit === "week")  d.setDate(d.getDate() + amount * 7);
        else if (unit === "month") d.setMonth(d.getMonth() + amount);
        else if (unit === "year")  d.setFullYear(d.getFullYear() + amount);
      };
      advance(result);

      if (cfg.advanceUntil !== undefined) {
        const limitRaw = resolveExpr(cfg.advanceUntil, $vars);
        if (limitRaw) {
          const limit = new Date(limitRaw);
          if (!isNaN(limit.getTime())) {
            limit.setHours(12, 0, 0, 0);
            // Bail when an iteration doesn't move the result (amount === 0
            // or any degenerate input) instead of grinding through the
            // safety counter. Cap raised to 5000 so a multi-year daily
            // advance can finish (730 iters for 2 years, etc.).
            let safety = 5000;
            while (result <= limit && safety-- > 0) {
              const prevTime = result.getTime();
              advance(result);
              if (result.getTime() === prevTime) break;
            }
          }
        }
      }

      const resultIso = result.toISOString();
      if (cfg.resultVar) $vars[cfg.resultVar] = resultIso;
      if (cfg.targetFieldId) {
        const occId = resolveExpr(cfg.targetOccurrenceIdExpr ?? cfg.targetOccurrenceId, $vars);
        if (occId) updates.push({ fieldId: cfg.targetFieldId, occurrenceId: occId, value: resultIso });
      }
      break;
    }

    // ---- COUNT_DATE_OVERDUE: count occurrences where date field < today ----
    case "COUNT_DATE_OVERDUE": {
      const { dateFieldId, targetFieldId } = cfg;
      if (!dateFieldId || !targetFieldId) break;
      const today = new Date(); today.setHours(0, 0, 0, 0);
      let count = 0;
      for (const occ of Object.values(occurrencesById)) {
        const fv = occ.fields?.[dateFieldId];
        if (!fv) continue;
        const dateVal = fv.value !== undefined ? fv.value : fv;
        if (!dateVal) continue;
        const d = parseLocalDate(dateVal);
        if (!d || isNaN(d.getTime())) continue;
        d.setHours(0, 0, 0, 0);
        if (d < today) count++;
      }
      updates.push({ fieldId: targetFieldId, value: count });
      break;
    }

    // ---- COUNT_DATE_UPCOMING: count occurrences where date field is within N days ----
    case "COUNT_DATE_UPCOMING": {
      const { dateFieldId, targetFieldId, withinDays = 7 } = cfg;
      if (!dateFieldId || !targetFieldId) break;
      const today = new Date(); today.setHours(0, 0, 0, 0);
      let count = 0;
      for (const occ of Object.values(occurrencesById)) {
        const fv = occ.fields?.[dateFieldId];
        if (!fv) continue;
        const dateVal = fv.value !== undefined ? fv.value : fv;
        if (!dateVal) continue;
        const d = parseLocalDate(dateVal);
        if (!d || isNaN(d.getTime())) continue;
        d.setHours(0, 0, 0, 0);
        const diffDays = Math.ceil((d - today) / (1000 * 60 * 60 * 24));
        if (diffDays >= 0 && diffDays <= withinDays) count++;
      }
      updates.push({ fieldId: targetFieldId, value: count });
      break;
    }

    // ---- UPDATE_STYLE: patch ownStyle on a module ----
    // cfg: { moduleId?, moduleIdExpr?, style: { background?, color?, border?, fontSize?, ... } }
    // All style values can be resolveExpr expressions (e.g. "$item.color" or "literal:#ff0000").
    case "UPDATE_STYLE": {
      const modId = resolveExpr(cfg.moduleId || cfg.moduleIdExpr || "$trigger.moduleId", $vars);
      if (!modId || !cfg.style) break;
      const resolvedStyle = {};
      for (const [key, val] of Object.entries(cfg.style)) {
        resolvedStyle[key] = resolveExpr(val, $vars) ?? val;
      }
      updates.push({ _effect: "UPDATE_MODULE", moduleId: modId, patch: { ownStyle: resolvedStyle } });
      break;
    }

    case "DELETE_MODULE": {
      const modId = resolveExpr(cfg.moduleId || cfg.moduleIdExpr || "$trigger.moduleId", $vars);
      if (modId) updates.push({ _effect: "DELETE_MODULE", moduleId: modId });
      break;
    }

    // ---- APPEND_TO_DOC: append a paragraph to a doc container occurrence ----
    case "APPEND_TO_DOC": {
      const occId = resolveExpr(cfg.occurrenceId || cfg.occurrenceIdExpr, $vars);
      const occ = occurrencesById[occId];
      if (!occ?.textmap) break;
      const text = String(resolveExpr(cfg.content, $vars) ?? "");
      if (!text) break;
      const newParagraph = { type: "paragraph", content: [{ type: "text", text }] };
      const updated = { ...occ, textmap: { ...occ.textmap, content: [...(occ.textmap.content || []), newParagraph] } };
      updates.push({ _effect: "UPDATE_OCCURRENCE", occurrence: updated });
      break;
    }

    // ---- PREPEND_OCCURRENCE: create occurrence at position 0 of container ----
    case "PREPEND_OCCURRENCE": {
      const instanceId = resolveExpr(cfg.instanceId || cfg.instanceIdExpr, $vars);
      const containerId = resolveExpr(cfg.containerId || cfg.containerIdExpr, $vars);
      if (instanceId && containerId) {
        updates.push({ _effect: "CREATE_OCCURRENCE_AT", instanceId, containerId, position: 0, fields: cfg.fields || {} });
      }
      break;
    }

    // ============================================================
    // APPLY_TEMPLATE — clone a template subtree into a target occurrence
    // cfg: { templateRef, targetOccurrenceVar, mode?: "append"|"replace"|"merge",
    //        unwrapRoot?, defaultFields?, replacements?, rootParent?, rootLabel?,
    //        resultVar? }
    //   replacements: { "{token}": expr } — find-and-replace over every cloned
    //     occurrence's textmap text nodes (e.g. { "{Date}": "$dayDate" }).
    //     Embedded child refs (instanceTextblock/moduleEmbed occurrenceId +
    //     instanceId) are auto-remapped to the clones, so a doc page template
    //     whose textblock child holds the H1 renders correctly after apply.
    //   rootParent: expr → parent id for the cloned ROOT (folder id ok). When
    //     set, mints a standalone new subtree (no clone-into-target); used to
    //     create one fresh page per apply. rootLabel: expr → override the root
    //     clone's module label. rootIdVar: bind the cloned root occurrence id
    //     to a $var (so the caller can pin it onto a panel, etc.). All optional
    //     — omit for the classic clone-into-target / unwrapRoot behavior
    //     (Daily Routine etc.).
    // ============================================================
    case "APPLY_TEMPLATE": {
      // The template picker offers a LOCAL VARIABLE whole (`$task`, a loop's item) — it cannot
      // drill to `.id` — so an occurrence object resolves to its id here, as the target does
      // just below. Before, `$task` reached `occurrencesById[<object>]` and applied nothing.
      const templateRefRaw = resolveExpr(cfg.templateRef, $vars);
      const templateRef = (typeof templateRefRaw === "object" && templateRefRaw !== null)
        ? (templateRefRaw.id || null)
        : templateRefRaw;
      const targetRaw = resolveExpr(cfg.targetOccurrenceVar, $vars);
      const targetOccurrenceId = (typeof targetRaw === "object" && targetRaw !== null)
        ? (targetRaw.id || null)
        : (typeof targetRaw === "string" ? targetRaw : null);
      // mode:
      //   "append" (default) — clone everything fresh (creates duplicates if applied twice)
      //   "replace"          — clear target's children first, then clone everything
      //   "merge"            — for each template node, if a sibling of the clone target
      //                        already carries the same identitySignature, skip cloning
      //                        that node and recurse into its template children with
      //                        target = matched node. Nodes with no identitySignature
      //                        always clone fresh. Use case: re-apply on day nav so
      //                        existing slots stay put but missing routine instances
      //                        get added.
      const mode = ["replace", "merge", "append"].includes(cfg.mode) ? cfg.mode : "append";
      // unwrapRoot:true — clone the template root's CHILDREN into target,
      // skipping the root node itself.
      const unwrapRoot = !!cfg.unwrapRoot;

      // defaultFields:{[fid]:expr} — merged into a clone's `fields` map at
      // CREATE_ITEM time. Avoids a follow-up LOOP+UPDATE_ITEM_FIELD pass whose
      // socket emits race the create's createQueue: if update_occurrence wins
      // the upsert order, the create's $set clobbers the date stamp.
      const resolvedDefaultFields = (() => {
        const out = {};
        const raw = cfg.defaultFields;
        if (!raw || typeof raw !== "object") return out;
        for (const [k, v] of Object.entries(raw)) {
          const resolved = resolveExpr(v, $vars);
          if (resolved == null || resolved === "") continue;
          out[k] = { value: resolved, flow: "in" };
        }
        return out;
      })();
      const hasDefaultFields = Object.keys(resolvedDefaultFields).length > 0;

      // omitFields:[fieldId] — fields a copy does NOT take from its source. A recurring task's day copy is that day's
      // own: copying Completed / Completed On handed every later Thursday a tick made on Oct 23 (2026-12-17).
      const omitFieldIds = new Set(Array.isArray(cfg.omitFields) ? cfg.omitFields.filter(Boolean) : []);
      const sourceFields = (srcOcc) => {
        const f = { ...(srcOcc?.fields || {}) };
        for (const id of omitFieldIds) delete f[id];
        return f;
      };

      // Which of those keys a given clone actually takes.
      //
      // INSTANCES and CONTAINERS take all of them. The comment here used to say
      // only instances did, "the Schedule's slot copies rely on this" — true
      // when slots were instances. They are CONTAINERS now, so the gate quietly
      // stopped covering the case it was written for: 40 of 50 children of
      // today's Schedule column had no date, and only ONE slot module out of 48
      // still bound the field, so the binding fallback caught almost nothing
      // (measured on poms grid 2026-08-05).
      //
      // Per-day copies NEED the value stamped, not inherited: the date is what
      // connects their content to the filter, and the same applies to the Day
      // Page's inner containers (user's call, 2026-08-05 — previously they
      // relied on the cascade from the column above, which left them with no
      // date of their own). CREATE_ITEM's auto-attach binding the field on the
      // clone is the desired outcome here, not the pollution the old comment
      // feared.
      //
      // ANY occurrence can carry fields — that is the model, so the rule is a
      // DENYLIST, not a list of blessed roles. Textblocks and artifacts added to
      // a day need the date exactly as much as instances and containers do, or
      // the filter cannot see them (user, 2026-08-05). Enumerating roles is how
      // this broke in the first place: the list said "instance", slots became
      // containers, and the case the comment described stopped being covered.
      //
      // PAGES and PANELS are the exception, and only because they are the
      // wrappers that carry their date in `filterOverride` instead — a stray
      // date key on a page wrapper is genuinely dead.
      const NO_DEFAULT_STAMP = new Set(["page", "panel"]);
      const defaultFieldsFor = (srcMod) => {
        if (!hasDefaultFields) return {};
        if (!NO_DEFAULT_STAMP.has(srcMod?.role)) return resolvedDefaultFields;
        const bound = Array.isArray(srcMod?.fieldBindings) ? srcMod.fieldBindings : [];
        if (bound.length === 0) return {};
        const boundIds = new Set(bound.map(b => b?.fieldId).filter(Boolean));
        const out = {};
        for (const [fid, val] of Object.entries(resolvedDefaultFields)) {
          if (boundIds.has(fid)) out[fid] = val;
        }
        return out;
      };

      // replacements:{ "[token]": expr } — find-and-replace pass over every
      // cloned occurrence's textmap. Each value expr is resolved once here;
      // the cloned textmap's text nodes get `[token]` → resolved string
      // substituted via substituteTextmapTokens (shared with applyUpdate's
      // COMPUTE_TEXTMAP path so there's one token-substitution impl). Use
      // case: a "Day Page" template whose textblock child carries the H1
      // "Day Page - {Date}" — applying it stamps the active date in.
      const resolvedReplacements = (() => {
        const out = {};
        const raw = cfg.replacements;
        if (!raw || typeof raw !== "object") return out;
        for (const [token, expr] of Object.entries(raw)) {
          const v = resolveExpr(expr, $vars);
          if (v == null) continue;
          out[token] = String(v);
        }
        return out;
      })();
      const hasReplacements = Object.keys(resolvedReplacements).length > 0;
      const applyReplacements = (tm) =>
        hasReplacements && tm ? substituteTextmapTokens(tm, resolvedReplacements) : (tm || null);

      // Embedded-reference remap. A doc page renders its child textblocks via
      // `instanceTextblock` (and moduleEmbed / instancePill) nodes inside its
      // OWN textmap, keyed by the child's occurrenceId (+ instanceId = child
      // module id). When we clone the page its children get fresh ids, so the
      // cloned page's textmap must be rewritten to point at the clones — else
      // it still references the template's textblock (renders the original or
      // nothing). occRemap/modRemap are filled as each node is cloned (depth-
      // first: children before their parent's textmap is built).
      const occRemap = new Map(); // srcOccId  → cloneOccId
      const modRemap = new Map(); // srcModId  → cloneModId
      const remapEmbeddedRefs = (tm) => {
        if (tm == null || (occRemap.size === 0 && modRemap.size === 0)) return tm;
        const walk = (node) => {
          if (!node || typeof node !== "object") return;
          if (node.attrs && typeof node.attrs === "object") {
            const a = node.attrs;
            if (a.occurrenceId && occRemap.has(a.occurrenceId)) a.occurrenceId = occRemap.get(a.occurrenceId);
            if (a.instanceId && modRemap.has(a.instanceId)) a.instanceId = modRemap.get(a.instanceId);
          }
          if (Array.isArray(node.content)) node.content.forEach(walk);
        };
        walk(tm);
        return tm;
      };
      // Combined: token replace THEN ref remap. substituteTextmapTokens already
      // deep-clones; when there are no replacements but we still need a remap,
      // clone here so we never mutate the shared template textmap in-place.
      const cloneTextmap = (tm) => {
        if (tm == null) return null;
        let out = applyReplacements(tm);
        if (out === tm) out = JSON.parse(JSON.stringify(tm));
        return remapEmbeddedRefs(out);
      };

      // A DOC draws its TEXTMAP and nothing else. A merge that clones a new child
      // into a doc node that already EXISTED (a day column built before the
      // template gained a section) only listed it, so it never appeared — the
      // listed-but-not-embedded class (2026-10-09). A freshly cloned doc needs
      // none of this: its textmap is the template's, remapped. Appends at the
      // end, as every other add to a doc does (helpers/docEmbedAppend).
      const embedNewInDoc = (parentId, childIds) => {
        if (!parentId || !childIds?.length) return;
        const parent = occurrencesById[parentId];
        if (!parent || !isDocParent(modulesById?.[parent.moduleId])) return;
        const drawn = new Set();
        const scan = (n) => { if (!n || typeof n !== "object") return; if (n.attrs?.occurrenceId) drawn.add(n.attrs.occurrenceId); (n.content || []).forEach(scan); };
        scan(parent.textmap);
        let tm = parent.textmap && typeof parent.textmap === "object" ? parent.textmap : null;
        for (const id of childIds) {
          if (drawn.has(id)) continue;
          const made = updates.find(u => u._effect === "CREATE_ITEM" && u.instance?.id === id);
          if (!made) continue;
          tm = appendDocEmbed(tm, docEmbedNode({ moduleId: made.template?.id, occurrenceId: id, role: made.template?.role }));
          drawn.add(id);
        }
        if (!tm || tm === parent.textmap) return;
        occurrencesById[parentId] = { ...parent, textmap: tm };
        updates.push({ _effect: "UPDATE_ITEM_TEXTMAP", itemId: parentId, textmap: tm });
      };

      // rootParent (optional): when set, the cloned ROOT is parented directly
      // here (a folder id is fine — pages parent to folders via parentId) and
      // no clone-into-an-existing-target is required. Used to mint a brand-new
      // top-level page from a template (e.g. one Day Page per date in the Day
      // Pages folder) rather than merging children into an existing page.
      // rootLabel (optional): overrides the root clone's module label so the
      // new page can be named per-apply (e.g. "Day Page - 2026-05-15").
      // Both default to undefined → every existing caller (Daily Routine etc.)
      // is byte-for-byte unchanged.
      const rootParentId = cfg.rootParent != null ? resolveExpr(cfg.rootParent, $vars) : null;
      const rootLabelOverride = cfg.rootLabel != null ? resolveExpr(cfg.rootLabel, $vars) : null;
      // rootSignature (optional): the caller NAMES this application's identity.
      //
      // A non-merge root is deliberately left unsigned below — signing it with
      // the derived `auto:<templateId>` would give every day column built from
      // one template the SAME signature. But that leaves the one node a rebuild
      // cannot recognise structurally, so the only thing standing between a
      // second application and a duplicate is a FIND over whatever payload the
      // client happens to hold. A caller that can name a per-application
      // identity ("daypage:col:2026-09-03") closes that, and the server can
      // then refuse a second create under the same parent.
      const rootSignatureOverride = cfg.rootSignature != null
        ? resolveExpr(cfg.rootSignature, $vars)
        : null;

      if (!templateRef) break;
      const target = occurrencesById[targetOccurrenceId];
      // target is required UNLESS rootParent is supplied (standalone clone).
      if (!rootParentId && (!targetOccurrenceId || !target)) break;

      // Walk the template subtree from occurrencesById, mint new ids, push CREATE_ITEM
      // per node so bindSocketToStore.CREATE_ITEM does the local dispatch + socket emit.
      const newId = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const newOccIds = [];
      const newOccStubs = []; // depth-first: leaves first, roots last. Each entry has .id so UPDATE can bind.

      function clone(srcOccId, parentId, isRoot) {
        const srcOcc = occurrencesById[srcOccId];
        if (!srcOcc) return null;
        const srcModId = srcOcc.moduleId;
        const srcMod = srcModId ? modulesById[srcModId] : null;
        if (!srcMod) return null;

        // MERGE: if a child of parentId already shares this template node's
        // identity, skip cloning and recurse into the template's children with
        // target = matched node.
        //
        // An UNSIGNED node falls back to a signature DERIVED from its own
        // template-occurrence id. That id is stable and unique, so the derived
        // signature is deterministic without mutating the template — the first
        // merge clones and stamps it, every later merge matches it.
        //
        // WHY: "no signature" used to mean "clone fresh EVERY merge", and
        // `Day Page: Build` merges into the same column on every app load. So
        // any node nobody had hand-signed was re-cloned on every load — that is
        // the bug that quietly produced 23 duplicate Daily Question wrappers in
        // one day (2026-07-31), and it made adding a section to a template a
        // trap rather than a feature, since identitySignature has no UI at all.
        // Per-day freshness still works: each day column is its OWN merge
        // target, so a routine item still clones once per day — it just can no
        // longer duplicate WITHIN a day.
        // Stamped on the clone too, so the NEXT merge can match it — and it is
        // stamped in EVERY mode, not only merge. That distinction cost 128
        // duplicate occurrences per day column (2026-08-07): `Day Page: Build`
        // clones a brand-new column through the DEFAULT (append) branch and
        // tops up existing ones through the MERGE branch, so a fresh column's
        // unsigned clones carried `identitySignature: null` while the very next
        // merge computed `auto:<templateChildId>` and matched nothing — it
        // re-cloned the WHOLE unsigned subtree once, permanently doubling it.
        // Measured on a date navigation: 128 CREATE_ITEM on the first merge
        // after a fresh build, 0 on every merge after that.
        //
        // The one node still left unsigned is a NON-merge ROOT. A merge root is
        // matched against the target's siblings, so it has always needed the
        // derived signature and keeps it. A non-merge root is a standalone
        // subtree the caller placed itself (`rootParent`) — its identity belongs
        // to whatever applied it (the server's Copy/Replace apply leaves it
        // unsigned for the same reason — cloneSubtree `signRoot:false`), and signing it would give
        // every day column built from one template the SAME signature as a
        // sibling of the board.
        // An explicit rootSignature WINS even over a signature the template
        // carries: the caller is naming the identity of THIS application, which
        // is the whole point of the option (a dated column, not "the template").
        const nodeSig = (isRoot && rootSignatureOverride)
          ? String(rootSignatureOverride)
          : (srcOcc.identitySignature
            || ((mode === "merge" || !isRoot) ? `auto:${srcOcc.id}` : null));

        if (mode === "merge") {
          const sig = nodeSig;
          const parentOcc = occurrencesById[parentId] || $vars.$allOccurrences?.find(o => o.id === parentId);
          const siblingIds = parentOcc?.occurrences || [];
          const resolveOcc = (id) => occurrencesById[id] || $vars.$allOccurrences?.find(o => o.id === id);
          let matched = siblingIds
            .map(resolveOcc)
            .find(o => o && o.identitySignature === sig);

          // ── A MATCH THE PARENT NO LONGER LISTS IS STILL A MATCH ────────────
          //
          // The scan above only sees the parent's `occurrences[]`. A child that
          // fell OUT of that array — the documented created-but-unlinked class,
          // which this repo has repaired from four directions — is invisible to
          // it, so merge concluded "not here yet" and cloned a second one. Then
          // a third. Measured on poms grid 2026-08-11: Monday August 10th
          // carried THREE of Journal / Notes / Tasks Completed / Highlights,
          // each group exactly one UNLISTED copy plus two listed ones.
          //
          // A signed child whose `parentId` points at this very parent IS the
          // node the signature names, listed or not. Matching it is what stops
          // the duplication at the source.
          //
          // LISTED WINS when both exist, deliberately: on a grid that already
          // carries duplicates, preferring the stray would top up the invisible
          // copy and leave the visible one stale. This never makes existing
          // data worse — it only stops new duplicates.
          //
          // SCOPED TO SIGNED NODES. An unsigned node was never matched by the
          // array scan either, so nothing changes for it; and `parentId` alone
          // is far too broad a net without a signature to pin identity.
          //
          // Only 7 occurrences on poms grid are signed-and-unlisted, and one of
          // them is a deliberately shared child (its parentId is the template it
          // was authored in, while three day columns list it). That one is never
          // reached here — merge looks for children of the TARGET, and its
          // parentId names the source.
          let adoptedUnlisted = false;
          if (!matched && sig) {
            const pool = Array.isArray($vars.$allOccurrences)
              ? $vars.$allOccurrences
              : Object.values(occurrencesById || {});
            const stray = pool.find(o => o && o.parentId === parentId && o.identitySignature === sig);
            if (stray) { matched = stray; adoptedUnlisted = true; }
          }

          if (matched) {
            // RE-LIST it, or the merge "succeeds" and the section stays invisible
            // — the parent renders `occurrences[]`, so topping up a node nobody
            // lists is the listed-but-not-embedded failure wearing a new hat.
            // Same idempotent append ADD_CHILD performs, via the same effect.
            if (adoptedUnlisted) {
              // Built from the LIVE overlay rather than the `siblingIds`
              // snapshot taken above: between the two, this pipeline may have
              // cloned children into this very parent, and a whole-array write
              // that cannot see them DELETES them. `siblingIds` stays the
              // fallback for a parent in neither overlay.
              const nextSiblings =
                listChildInOverlays(parentId, matched.id, occurrencesById, $vars)
                || [...siblingIds, matched.id];
              updates.push({
                _effect: "UPDATE_OCCURRENCE",
                occurrence: { id: parentId, occurrences: nextSiblings },
                occurrencesBase: nextSiblings.filter((id) => id !== matched.id),
              });
            }
            // Track child IDs we add this pass so downstream same-pipeline FINDs
            // walking matched.occurrences[] see them. Without this, recursive
            // clones into a matched node are invisible to FINDs that ran later
            // in the same pipeline (the optimistic stub was never patched).
            //
            // "New" is measured against the MATCHED node's own children, and the
            // patch starts from its READ-MODEL record, not the raw stored row.
            // Both were wrong (2026-10-09): the check read the node's SIBLINGS, so
            // children it already had were appended again; and the patch spread
            // `matched` — the raw row from `occurrencesById` — over the enriched
            // record, dropping `_ancestors`, so every later "under this column"
            // FIND in the same run missed the node (Day Page: Build's Daily
            // Question pass found nothing once the section sat a level deeper).
            const addedChildIds = [];
            const ownChildren = matched.occurrences || [];
            for (const childOccId of (srcOcc.occurrences || [])) {
              const childCloneId = clone(childOccId, matched.id, false);
              if (childCloneId && !ownChildren.includes(childCloneId) && !addedChildIds.includes(childCloneId)) {
                addedChildIds.push(childCloneId);
              }
            }
            embedNewInDoc(matched.id, addedChildIds);
            if (addedChildIds.length && Array.isArray($vars.$allOccurrences)) {
              const record = $vars.$allOccurrences.find(o => o && o.id === matched.id) || matched;
              const have = record.occurrences || [];
              const fresh = addedChildIds.filter(id => !have.includes(id));
              if (fresh.length) {
                const patched = { ...record, occurrences: [...have, ...fresh] };
                for (const key of ["$allOccurrences", "$allItems", "$allContainers", "$allPages", "$allPanels", "$allInstances"]) {
                  if (Array.isArray($vars[key])) $vars[key] = $vars[key].map(o => (o && o.id === matched.id ? patched : o));
                }
              }
            }
            return matched.id;
          }
        }

        // ── A COPY IS ANOTHER OCCURRENCE OF THE SAME MODULE ────────────────
        // User, 2026-10-21: *"copy link the ones into template and then copy the
        // template one … they all keep the same module"*. An applied copy points
        // at the template node's own module, like a Copy drag does; what differs
        // per copy (its name, field values, text, placement style) lives on the
        // occurrence. A root renamed per apply ("Tuesday, October 21st") takes
        // the name as its OCCURRENCE label (user: *"we can change the label on
        // occurances without affecting the original model"*). Editing a copy's
        // bindings or module style now edits the template's too — the user's call.
        // (Until now each template node got one copy module, stamped
        // `clonedFromModuleId`; migration 0423 folds those back.)
        const cloneModId = srcModId;
        // A copy shares its source's module, so the source's own NAME lives on its occurrence and must come along —
        // without it a task named "Peer Support Group - Froedtert" was copied as its module, "Appointment".
        const cloneLabel = (isRoot && rootLabelOverride) ? rootLabelOverride : (srcOcc.label || null);
        const cloneOccId = newId();
        occRemap.set(srcOccId, cloneOccId);
        if (srcModId) modRemap.set(srcModId, cloneModId);

        // ── A FED CHILD IS NOT CLONED — IT IS RE-MATERIALIZED ─────────────────
        // User's call, 2026-08-07: a graph's membership comes from its FEED, not
        // from hand-dragged occurrences. So a child carrying `meta.feedSourceId`
        // is DERIVED data — feedSync minted it from the owner's `feed` config —
        // and copying it into the clone duplicates a query result instead of
        // re-running the query.
        //
        // Measured before changing anything (2026-08-07): test grid 2's Day Page
        // template has 136 descendants and **128 of them are feed copies** under
        // the Emotions Wheel, so APPLY_TEMPLATE cloned the whole 128-row wheel
        // into EVERY day column. That is why a test-grid-2 day column is 136
        // nodes and a poms grid one is 7-11.
        //
        // THIS ONLY WORKS BECAUSE THE CLONE CARRIES `feed` (see the instance
        // payload below). Skipping fed children WITHOUT that would leave every
        // cloned graph permanently empty — the two halves are one change, and
        // shipping half of it is strictly worse than shipping neither.
        //
        // A hand-placed child is untouched: feedSync only ever collects children
        // carrying `meta.feedSourceId` (pinned by a test since July), so the two
        // kinds coexist and only the derived one is skipped here.
        const childIds = [];
        for (const childOccId of (srcOcc.occurrences || [])) {
          const childSrc = occurrencesById[childOccId]
            || $vars.$allOccurrences?.find(o => o.id === childOccId);
          if (childSrc?.meta?.feedSourceId) continue;
          const childCloneId = clone(childOccId, cloneOccId, false);
          if (childCloneId) childIds.push(childCloneId);
        }

        // ── THE CALLER DECLARED THIS NODE UNIQUE UNDER ITS PARENT ──────────
        //
        // `rootSignature` says "this signature IS this node's identity here",
        // which is what lets the server refuse a duplicate. It must be OPT-IN,
        // not inferred from carrying a signature at all: a signature is also
        // used as a shared MARKER — measured, eight weekday/layer templates
        // deliberately share `day-container` under one real page — and refusing
        // a ninth would be a legitimate write silently dropped.
        const uniqueUnderParent = isRoot && !!rootSignatureOverride;
        // `signatureUnique` rides in META, not at the top level: `meta` is Mixed,
        // and an undeclared top-level key is silently stripped by Mongoose strict
        // mode — the class that left `Operation.priority` inert for months.
        const newOccMeta = isRoot
          ? { ...(srcOcc.meta || {}), appliedFromTemplateId: templateRef,
              ...(uniqueUnderParent ? { signatureUnique: true } : {}) }
          : { ...(srcOcc.meta || {}) };

        updates.push({
          _effect: "CREATE_ITEM",
          // The module already exists: the effect places the occurrence only.
          // `template` still rides along for the role/kind the in-pass slices read.
          templateExists: true,
          template: { id: cloneModId, role: srcMod.role, kind: srcMod.kind, label: srcMod.label || srcMod.name },
          instance: {
            id: cloneOccId,
            templateId: cloneModId,
            ...(cloneLabel ? { label: cloneLabel } : {}),
            parentId,
            fields: { ...sourceFields(srcOcc), ...defaultFieldsFor(srcMod) },
            textmap: cloneTextmap(srcOcc.textmap),
            viewId: srcOcc.viewId || null,
            meta: newOccMeta,
            // The OTHER half of skipping fed children above: the clone inherits
            // the pull-query, so feedSync re-materializes the rows against the
            // clone's own effective filter instead of inheriting a snapshot of
            // the template's. Without this, a cloned graph would be empty
            // forever. `feed` is plain config on the occurrence, so carrying it
            // is a copy, not a new mechanism.
            ...(srcOcc.feed ? { feed: srcOcc.feed } : {}),
            identitySignature: nodeSig,
            // Children IDs included directly so the new occurrence is
            // created WITH its child list (CREATE_ITEM handler now honors
            // inst.occurrences). Avoids the race where a separate
            // UPDATE_OCCURRENCE patches occurrences[] outside the server's
            // createQueue and gets clobbered.
            occurrences: childIds,
          },
        });

        newOccIds.push(cloneOccId);

        // The parent now HOLDS this child, in-pipeline. CREATE_ITEM appends it
        // for real (server-side `$push`); this mirrors that into the overlays so
        // anything later in the SAME pipeline that reads the parent's list —
        // the merge signature scan, the adoption re-list below — sees it. Left
        // out, that list is a snapshot from before the first create and every
        // whole-array write built from it silently drops these clones.
        listChildInOverlays(parentId, cloneOccId, occurrencesById, $vars);

        const stub = {
          id: cloneOccId,
          moduleId: cloneModId,
          targetId: cloneModId,
          parentId,
          fields: srcMod.role === "instance"
            ? { ...sourceFields(srcOcc), ...resolvedDefaultFields }
            : sourceFields(srcOcc),
          occurrences: childIds,
          meta: newOccMeta,
          identitySignature: nodeSig,
          role: srcMod.role,
          ...(cloneLabel ? { label: cloneLabel } : {}),
        };
        newOccStubs.push(stub);

        // Optimistic publish so subsequent FIND/LOOP in same pipeline sees it.
        // Mirror into role-filtered slices too — otherwise a follow-up FIND with
        // `over: "$allInstances"` (etc.) is blind to in-pipeline clones.
        if (Array.isArray($vars.$allOccurrences)) {
          $vars.$allOccurrences = [...$vars.$allOccurrences, stub];
          if (Array.isArray($vars.$allItems)) {
            $vars.$allItems = [...$vars.$allItems, stub];
          }
          if (stub.role === "container" && Array.isArray($vars.$allContainers)) {
            $vars.$allContainers = [...$vars.$allContainers, stub];
          } else if (stub.role === "page" && Array.isArray($vars.$allPages)) {
            $vars.$allPages = [...$vars.$allPages, stub];
          } else if (stub.role === "panel" && Array.isArray($vars.$allPanels)) {
            $vars.$allPanels = [...$vars.$allPanels, stub];
          } else if (stub.role === "instance" && Array.isArray($vars.$allInstances)) {
            $vars.$allInstances = [...$vars.$allInstances, stub];
          }
        }

        return cloneOccId;
      }

      // Mode "replace" first clears the target's children
      if (mode === "replace" && target && (target.occurrences || []).length) {
        updates.push({
          _effect: "UPDATE_OCCURRENCE",
          occurrence: { id: target.id, occurrences: [] },
        });
      }

      let rootCloneId = null;
      if (rootParentId) {
        // Standalone clone: the whole template (root included) becomes a new
        // subtree parented to rootParentId. unwrapRoot is ignored here — the
        // root IS the thing we want (e.g. the Day Page doc page itself).
        rootCloneId = clone(templateRef, rootParentId, true);
        if (!rootCloneId) break;
      } else if (unwrapRoot) {
        // Clone only the template root's CHILDREN into target (skip root node).
        const templateRoot = occurrencesById[templateRef];
        if (templateRoot) {
          const before = new Set(target.occurrences || []);
          const made = [];
          for (const childOccId of (templateRoot.occurrences || [])) {
            const id = clone(childOccId, target.id, false);
            if (id && !before.has(id)) made.push(id);
          }
          if (mode === "merge") embedNewInDoc(target.id, made);
        }
      } else {
        rootCloneId = clone(templateRef, target.id, true);
        if (!rootCloneId) break;
      }

      // CREATE_ITEM auto-appends each new occurrence to its parent.

      // Every clone's ancestor chain, resolved once the whole subtree exists —
      // a child is stubbed before its parent, so this cannot happen inline.
      // Without it an ancestor-scoped FIND over the clones matches nothing.
      stampCloneAncestors(newOccStubs, context.occurrencesById);

      // resultVar holds full stubs (each has .id) so downstream LOOP+UPDATE
      // can bind to the records via `as: "$newOcc"` and `path: "$newOcc.fields..."`
      if (cfg.resultVar) $vars[cfg.resultVar] = newOccStubs;
      if (cfg.resultIdsVar) $vars[cfg.resultIdsVar] = newOccIds;
      // rootIdVar — the cloned ROOT occurrence id (null for unwrapRoot, which
      // has no single root). Lets the caller wire the new page somewhere, e.g.
      // LINK_OCCURRENCE_TO_PARENT it onto a panel as an inactive tab.
      if (cfg.rootIdVar && rootCloneId) $vars[cfg.rootIdVar] = rootCloneId;
      break;
    }

    // ============================================================
    // COPY_OCCURRENCE — clone an arbitrary occurrence subtree into a target
    // cfg: {
    //   sourceOccurrenceVar,  // expr → source occurrence id (the thing to copy)
    //   targetOccurrenceVar,  // expr → target parent occurrence id (where to place clones)
    //   includeChildren?:bool (default true)  // shallow copy when false
    //   resultVar?, resultIdsVar?             // bind clone stubs / ids
    // }
    // Differs from APPLY_TEMPLATE in that:
    //   - source need not be a template (no meta.templateName requirement)
    //   - copies keep the source's module (a copy is another occurrence of it)
    //   - cloned root occurrence doesn't get appliedFromTemplateId stamped
    //   - no merge mode (always fresh clones)
    // Shares the CREATE_ITEM effect machinery, so the optimistic local
    // dispatch + per-node socket emit path is identical.
    // ============================================================
    case "COPY_OCCURRENCE": {
      const sourceRaw = resolveExpr(cfg.sourceOccurrenceVar, $vars);
      const sourceOccurrenceId = (typeof sourceRaw === "object" && sourceRaw !== null)
        ? (sourceRaw.id || null)
        : (typeof sourceRaw === "string" ? sourceRaw : null);
      const targetRaw = resolveExpr(cfg.targetOccurrenceVar, $vars);
      const targetOccurrenceId = (typeof targetRaw === "object" && targetRaw !== null)
        ? (targetRaw.id || null)
        : (typeof targetRaw === "string" ? targetRaw : null);
      const includeChildren = cfg.includeChildren !== false; // default true

      if (!sourceOccurrenceId || !targetOccurrenceId) break;
      const source = occurrencesById[sourceOccurrenceId];
      const target = occurrencesById[targetOccurrenceId];
      if (!source || !target) break;

      const newId = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const newOccIds = [];
      const newOccStubs = [];

      function clone(srcOccId, parentId) {
        const srcOcc = occurrencesById[srcOccId];
        if (!srcOcc) return null;
        const srcModId = srcOcc.moduleId;
        const srcMod = srcModId ? modulesById[srcModId] : null;
        if (!srcMod) return null;

        const cloneModId = srcModId; // a copy is another occurrence of the same module
        const cloneOccId = newId();

        const childIds = [];
        if (includeChildren) {
          for (const childOccId of (srcOcc.occurrences || [])) {
            const childCloneId = clone(childOccId, cloneOccId);
            if (childCloneId) childIds.push(childCloneId);
          }
        }

        updates.push({
          _effect: "CREATE_ITEM",
          templateExists: true,
          template: { id: cloneModId, role: srcMod.role, kind: srcMod.kind, label: srcMod.label || srcMod.name },
          instance: {
            id: cloneOccId,
            templateId: cloneModId,
            parentId,
            fields: { ...(srcOcc.fields || {}) },
            textmap: srcOcc.textmap || null,
            viewId: srcOcc.viewId || null,
            meta: { ...(srcOcc.meta || {}) },
            identitySignature: srcOcc.identitySignature || null,
            occurrences: childIds,
          },
        });

        newOccIds.push(cloneOccId);

        // Same mirroring as APPLY_TEMPLATE's clone: a copy made into a parent
        // that a LATER step writes as a whole array must be visible in that
        // array. Patched here rather than only at the merge that revealed it —
        // the emitter is the class, and a second door left open re-creates it.
        listChildInOverlays(parentId, cloneOccId, occurrencesById, $vars);

        const stub = {
          id: cloneOccId,
          moduleId: cloneModId,
          targetId: cloneModId,
          parentId,
          fields: { ...(srcOcc.fields || {}) },
          occurrences: childIds,
          meta: { ...(srcOcc.meta || {}) },
          identitySignature: srcOcc.identitySignature || null,
          role: srcMod.role,
        };
        newOccStubs.push(stub);

        if (Array.isArray($vars.$allOccurrences)) {
          $vars.$allOccurrences = [...$vars.$allOccurrences, stub];
          if (Array.isArray($vars.$allItems)) {
            $vars.$allItems = [...$vars.$allItems, stub];
          }
          if (stub.role === "container" && Array.isArray($vars.$allContainers)) {
            $vars.$allContainers = [...$vars.$allContainers, stub];
          } else if (stub.role === "page" && Array.isArray($vars.$allPages)) {
            $vars.$allPages = [...$vars.$allPages, stub];
          } else if (stub.role === "panel" && Array.isArray($vars.$allPanels)) {
            $vars.$allPanels = [...$vars.$allPanels, stub];
          } else if (stub.role === "instance" && Array.isArray($vars.$allInstances)) {
            $vars.$allInstances = [...$vars.$allInstances, stub];
          }
        }

        return cloneOccId;
      }

      const rootCloneId = clone(sourceOccurrenceId, target.id);
      if (!rootCloneId) break;

      // Same reason as the APPLY_TEMPLATE path above.
      stampCloneAncestors(newOccStubs, context.occurrencesById);

      if (cfg.resultVar) $vars[cfg.resultVar] = newOccStubs;
      if (cfg.resultIdsVar) $vars[cfg.resultIdsVar] = newOccIds;
      // Convenience scalar — same shape as APPLY_TEMPLATE returns nothing of
      // the kind, but a single-source copy almost always wants the new root
      // id available downstream without indexing the stubs array.
      if (cfg.resultIdVar) $vars[cfg.resultIdVar] = rootCloneId;
      break;
    }

    // ---- UPDATE_VIEW: update a view record (e.g. set activeOccurrenceId) ----
    // cfg: { viewId, viewIdExpr?, activeOccurrenceId?, patch? }
    // ---- OPEN_URLS: open links in the browser (helpers/openUrls). `urls` is a list of link chips, records with a
    // url, or addresses. Applied on the page, inside the click that ran the operation (a browser allows tabs only then).
    case "OPEN_URLS": {
      const urls = urlsFrom(resolveExpr(cfg.urls, $vars));
      if (urls.length) updates.push({ _effect: "OPEN_URLS", urls });
      break;
    }

    case "UPDATE_VIEW": {
      const viewId = resolveExpr(cfg.viewId || cfg.viewIdExpr, $vars);
      const patch = { ...(cfg.patch || {}) };
      if (cfg.activeOccurrenceId !== undefined) {
        patch.activeOccurrenceId = resolveExpr(cfg.activeOccurrenceId, $vars);
      }
      if (viewId && Object.keys(patch).length > 0) {
        updates.push({ _effect: "UPDATE_VIEW", viewId, patch });
      }
      break;
    }

    // ---- SET_TEXTMAP: set or append to an occurrence's textmap (doc content) ----
    case "SET_TEXTMAP": {
      const occId = resolveExpr(cfg.occurrenceId || cfg.occurrenceIdExpr, $vars);
      const occ = occurrencesById[occId];
      if (!occ) break;
      const text = String(resolveExpr(cfg.content, $vars) ?? "");
      if (!text) break;
      const newNode = { type: cfg.nodeType || "paragraph", content: [{ type: "text", text }] };
      if (cfg.mode === "replace" || !occ.textmap) {
        updates.push({ _effect: "UPDATE_OCCURRENCE", occurrence: { ...occ, textmap: { type: "doc", content: [newNode] } } });
      } else {
        const position = cfg.position === "start" ? 0 : (occ.textmap.content || []).length;
        const newContent = [...(occ.textmap.content || [])];
        newContent.splice(position, 0, newNode);
        updates.push({ _effect: "UPDATE_OCCURRENCE", occurrence: { ...occ, textmap: { ...occ.textmap, content: newContent } } });
      }
      break;
    }

    // ---- RESET_RECURRING_TASK: reset completionField + advance dueDate by N days ----
    // cfg: { completionFieldId, dueDateFieldId, recurrenceDays, occurrenceIdExpr? }
    // Triggered via onComplete; reads dueDate from trigger occurrence, advances by recurrenceDays.
    case "RESET_RECURRING_TASK": {
      const occId = resolveExpr(cfg.occurrenceIdExpr || "$trigger.occurrenceId", $vars);
      const { completionFieldId, dueDateFieldId } = cfg;
      const recurrenceDays = Number(resolveExpr(cfg.recurrenceDaysExpr, $vars) ?? cfg.recurrenceDays ?? 0);
      if (!occId || !completionFieldId) break;

      // Reset the completion field to false
      updates.push({ _effect: "UPDATE_ITEM_FIELD", itemId: occId, fieldId: completionFieldId, value: false, subKind: "value" });

      // Advance dueDate if recurrenceDays > 0
      if (dueDateFieldId && recurrenceDays > 0) {
        const occ = occurrencesById[occId];
        const existingFv = occ?.fields?.[dueDateFieldId];
        const rawDate = existingFv?.value !== undefined ? existingFv.value : existingFv;
        const baseDate = rawDate && !isNaN(new Date(rawDate).getTime()) ? new Date(rawDate) : new Date();
        const newDate = new Date(baseDate);
        newDate.setDate(newDate.getDate() + recurrenceDays);
        updates.push({ _effect: "UPDATE_ITEM_FIELD", itemId: occId, fieldId: dueDateFieldId, value: newDate.toISOString(), subKind: "value" });
      }
      break;
    }

    // ---- CREATE_FOLDER: find/create folder by name under a parent ----
    // Idempotent: if folder with same name + parentId already exists, returns existing ID.
    // Sets $lastCreatedFolderId in $vars.
    // cfg: { name, parentId?, parentIdExpr?, folderType? }
    case "CREATE_FOLDER": {
      const name = resolveExpr(cfg.name, $vars) ?? cfg.name;
      const parentId = resolveExpr(cfg.parentId || cfg.parentIdExpr, $vars) ?? null;
      const folderType = cfg.folderType || "normal";
      if (!name) break;

      // Check if folder already exists in state (state.folders is an array)
      const allFolders = context.state?.folders || [];
      const existing = allFolders.find(f => f.name === name && f.parentId === parentId);
      if (existing) {
        $vars["$lastCreatedFolderId"] = existing.id;
        break;
      }

      // Generate ID and push effect to create
      const folderId = globalThis.crypto?.randomUUID?.() ?? String(Date.now());
      $vars["$lastCreatedFolderId"] = folderId;
      updates.push({ _effect: "CREATE_FOLDER", folderId, name, parentId, folderType });
      break;
    }

    // ---- HIDE_OCCURRENCE: hide an occurrence from rendering ----
    // Sets occurrence.hidden = true via server. Used in place of "untilDone" mode.
    // cfg: { occurrenceIdExpr? }  — defaults to $trigger.occurrenceId
    case "HIDE_OCCURRENCE": {
      const occId = resolveExpr(cfg.occurrenceIdExpr || "$trigger.occurrenceId", $vars);
      if (occId) updates.push({ _effect: "HIDE_OCCURRENCE", occurrenceId: occId });
      break;
    }

    // ---- SHOW_OCCURRENCE: reverse a HIDE_OCCURRENCE ----
    case "SHOW_OCCURRENCE": {
      const occId = resolveExpr(cfg.occurrenceIdExpr || "$trigger.occurrenceId", $vars);
      if (occId) updates.push({ _effect: "SHOW_OCCURRENCE", occurrenceId: occId });
      break;
    }

    // ---- ADD_TO_POOL: create a new instance + add to pool container ----
    // cfg: { poolId, label?, labelExpr? }
    // `poolContainerId` accepted as legacy alias (see fieldsByOptionsSource
    // unification and BUGS.md #21).
    case "ADD_TO_POOL": {
      const poolId = resolveExpr(cfg.poolId ?? cfg.poolContainerId, $vars);
      const label = resolveExpr(cfg.labelExpr, $vars) ?? cfg.label ?? "New Item";
      if (poolId) {
        updates.push({ _effect: "ADD_TO_POOL", poolId, label });
      }
      break;
    }

    // ---- REMOVE_FROM_POOL: delete an occurrence from a pool container ----
    // cfg: { poolId, moduleIdExpr? }
    // Finds the specific pool occurrence whose moduleId matches within the pool container.
    // Only removes that one canonical pool occurrence — not schedule copies.
    case "REMOVE_FROM_POOL": {
      const moduleId = resolveExpr(cfg.moduleIdExpr || "$trigger.instanceId", $vars);
      const poolId = resolveExpr(cfg.poolId ?? cfg.poolContainerId, $vars);
      if (moduleId && poolId) {
        updates.push({ _effect: "REMOVE_FROM_POOL", moduleId, poolId });
      }
      break;
    }

    // ---- DISPLAY_LOCAL_FIELDS: show evaluated rows on the operation node ----
    // cfg: { fields: [{ label, expr }] }
    // Returns _effect so callers (OpItem) can render them on the node card.
    case "DISPLAY_LOCAL_FIELDS": {
      const rows = (cfg.fields || []).map(f => ({
        label: f.label || f.expr || "",
        value: resolveExpr(f.expr, $vars),
      }));
      updates.push({ _effect: "DISPLAY_LOCAL_FIELDS", rows });
      break;
    }

    // ---- CYCLE_FIELD_VALUE: rotate through a select field's options by day-of-year ----
    // cfg: { sourceFieldId, targetFieldId, cycleBy: "dayOfYear" | "sequential" }
    // Picks options[dayOfYear % n].label and writes to targetFieldId as a display value.
    case "CYCLE_FIELD_VALUE": {
      const sourceField = fieldsById?.[cfg.sourceFieldId];
      const options = resolveOptions(sourceField, { fieldsById, occurrencesById, modulesById, foldersById }).options;
      if (options.length === 0) break;
      let idx = 0;
      if (cfg.cycleBy === "sequential") {
        // Sequential: idx based on a $counter var or just day-of-year fallback
        idx = Math.floor(Math.abs(resolveExpr(cfg.counterExpr || "$dayOfYear", $vars) || 0)) % options.length;
      } else {
        // Default: day-of-year
        const now = $vars?.["$today"] || $vars?.["$now"] ? new Date($vars["$today"] || $vars["$now"]) : new Date();
        const startOfYear = new Date(now.getFullYear(), 0, 0);
        const dayOfYear = Math.floor((now - startOfYear) / 86400000);
        idx = dayOfYear % options.length;
      }
      const chosen = options[idx];
      if (chosen && cfg.targetFieldId) {
        updates.push({ fieldId: cfg.targetFieldId, value: chosen.label ?? chosen.value ?? "" });
      }
      break;
    }

    // ---- PICK_RANDOM_FROM_POOL: pick a random child from a pool container ----
    // cfg: { poolId, varName? }
    // Stores the picked module's label in $vars[varName] (default: "$pickedLabel").
    // Uses the pool container's occurrence.occurrences array for ordering.
    case "PICK_RANDOM_FROM_POOL": {
      const containerId = resolveExpr(cfg.poolId, $vars);
      const varName = cfg.varName || "$pickedLabel";
      if (!containerId) break;

      // Find the pool container's occurrence to get ordered child IDs
      const containerOcc = Object.values(occurrencesById).find(o => o.moduleId === containerId);
      if (!containerOcc?.occurrences?.length) break;

      const childOccIds = containerOcc.occurrences;
      const randomIdx = Math.floor(Math.random() * childOccIds.length);
      const pickedOcc = occurrencesById[childOccIds[randomIdx]];
      if (!pickedOcc) break;

      // Prefer a specific field value if fieldId given; fall back to module label
      if (cfg.fieldId) {
        const fv = pickedOcc.fields?.[cfg.fieldId];
        $vars[varName] = fv?.value !== undefined ? fv.value : (fv ?? "");
      } else {
        const mod = modulesById[pickedOcc.moduleId];
        $vars[varName] = mod?.label ?? "";
      }
      break;
    }

    case "RUN_OPERATION": {
      // Invoke another operation's pipeline inline. Look up by id (preferred,
      // stable) or by operationName (ergonomic for hand-written seeds).
      // The called op runs with the SAME `transaction` (so its $trigger.* is
      // identical to the caller's) but with a FRESH $vars built from its own
      // sources — that's important: vars from the caller would clobber the
      // callee's INIT_VARs and vice versa. Effects from the called op bubble
      // up and merge into the caller's effect list.
      //
      // Recursion guard: depth tracked via context._opCallDepth, capped at 4.
      const depth = (context._opCallDepth || 0);
      if (depth >= 4) {
        console.warn("[RUN_OPERATION] recursion depth cap hit, skipping");
        break;
      }

      let subOp = null;
      if (cfg.operationId) {
        subOp = operationsById[cfg.operationId];
      } else if (cfg.operationName) {
        const wanted = String(cfg.operationName);
        subOp = Object.values(operationsById).find(o => o?.name === wanted) || null;
      }
      if (!subOp) {
        console.warn(`[RUN_OPERATION] operation not found: ${cfg.operationId || cfg.operationName}`);
        break;
      }

      const { executePipeline: _execPipeline, executeOperation: _execOp } = context._executors || {};
      // ARGUMENTS (2026-09-30): `cfg.vars` maps a callee var to an expression
      // resolved HERE, in the caller — { "$day": "$day" } is how a per-date
      // loop hands one date to "Schedule: Build Day". They are folded in after
      // the callee's built-ins, like the API's run-with-vars.
      let childVars = context._extraVars;
      if (cfg.vars && typeof cfg.vars === "object") {
        childVars = { ...(context._extraVars || {}) };
        for (const [k, expr] of Object.entries(cfg.vars)) {
          childVars[k.startsWith("$") ? k : `$${k}`] = resolveExpr(expr, $vars);
        }
      }
      // A CALLEE SEES WHAT THIS RUN ALREADY CREATED. Creates land in the shared
      // `context.occurrencesById` overlay at once, but a callee builds its
      // collections from the sweep's cached read model, which predates them — so
      // "Day Page: Build Day" could not find the Schedule column "Schedule: Build
      // Day" had just made for the same date. Only dropped when the read model
      // is out of step with the overlay, so a steady-state sweep keeps the cache.
      // (`updates` here is THIS STEP's list, not the run's — so the test is
      // whether the shared overlay has rows the read model does not.)
      const cached = context._allItemsCache;
      const stale = Array.isArray(cached) && cached.length !== Object.keys(context.occurrencesById || {}).length;
      // `_deferSuspend`: a pause in the callee comes back to this step instead of being handled by the callee, so the
      // caller waits for it too (executeSteps chains the caller's rest behind it, 2026-10-25).
      const childContext = { ...context, _opCallDepth: depth + 1, _deferSuspend: true, ...(stale ? { _allItemsCache: null } : {}) };
      if (subOp.pipeline && _execPipeline) {
        updates.push(..._execPipeline(subOp, childContext, transaction, childVars));
      } else if (_execOp) {
        updates.push(..._execOp(subOp, null, transaction, childContext));
      }
      break;
    }

    case "SCROLL_TO": {
      // Bring an occurrence into view and flash it — the same scroll+highlight
      // the search results and representation chips use. cfg: { itemId | target
      // | itemIdExpr, block } where block is "center" (default) | "start" |
      // "nearest". No-op when the occurrence isn't currently rendered.
      const target = resolveExpr(cfg.itemIdExpr ?? cfg.itemId ?? cfg.target, $vars);
      const itemId = target && typeof target === "object" ? target.id : target;
      if (itemId) {
        updates.push({ _effect: "SCROLL_TO", itemId: String(itemId), block: cfg.block || "center" });
      }
      break;
    }

    case "SET_FILTER": {
      // Write a filter value to grid.activeFilterValues[fieldId].
      // cfg: { fieldId, valueExpr } — fieldId is the filter column; valueExpr resolves to a value.
      const fieldId = cfg.fieldId;
      const value = resolveExpr(cfg.valueExpr ?? cfg.value, $vars);
      if (fieldId && value != null) {
        updates.push({ _effect: "SET_FILTER", fieldId, value: String(value) });
      }
      break;
    }

    default:
      break;
  }

  return updates;
}
