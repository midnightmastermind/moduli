// client/src/state/bindSocketToStore.js
// =========================================
// bindSocketToStore.js — CLEAN + CONSISTENT
// ✅ UPDATED for no-echo rooms:
// - Other windows must self-heal if their active grid is deleted.
// =========================================

import { openUrls } from "../helpers/openUrls";
import { dropStaleFieldWrites, noteFieldWrites } from "../helpers/staleSweep";
import { buildParentMap, allAncestorsOf } from "../helpers/dragHitTesting";
import { ActionTypes } from "./actions";
import { dropEmbedsOf } from "../helpers/embedRegistry";
import { runMatchingOperations, runMatchingOperationsSliced, executeOperation, executePipeline, setOpApplyingEffects, snapshotOpsApplying, markOpsApplying } from "../helpers/operationExecutor";
import { kindForNewModule, styleKeysOf } from "../helpers/operationActions";
import { setComputedValuesAction, createModuleAction, updateModuleAction, deleteModuleAction, createOccurrenceAction, initFilterNavAction, setFilterNavAction, updateGridAction } from "./actions";
import { toast, pushTxNotification, upsertGesturePill } from "./notificationStore";
import { describeSnapshotTransaction } from "../helpers/transactionScope";
import { afterPaint } from "../helpers/afterPaint";
import { measureCoalesceKey, mergeMeasureTransaction } from "../helpers/measureCoalesce";
import { makeOpNotificationCallbacks } from "../helpers/opResultSummary";
import { loadSweepWorkerSafe } from "../helpers/opSweepCore";
import { runSweepInWorker, sweepWorkerEnabled } from "../helpers/opSweepWorkerClient";
import { syncAllFeeds } from "../helpers/feedSync";
import { jumpToOccurrence } from "../helpers/jumpToOccurrence";
import { autoScrollWhenReady, browserTakeoverSubscription } from "../helpers/autoScrollOnLoad";
import {
  setOccurrenceFieldValue,
  createOccurrenceInContainer,
  createInstanceInContainer,
  deleteOccurrence,
  updateModule,
  deleteModule,
  updateOccurrence,
  updateOccurrenceFilterOverride,
  ensureModuleBindingsForOccurrenceFields,
  updateView,
} from "../helpers/CommitHelpers";
import { flushOfflineQueue, safeEmit, peekOfflineQueue } from "../helpers/offlineQueue";
import { applyQueuedEditsToPayload } from "../helpers/queuedEdits.js";
import { beginAction, endAction, setActionCloseHook, captureAction, retainAction, releaseAction, runInAction, runDerived, getActionId, isDerived } from "../helpers/actionScope";
import { runSliced } from "../helpers/sliceWork";
import { keepEarlyEffects } from "../helpers/earlyMisses";
import { makeInteractionHold } from "../helpers/interactionHold";
import { makeOccOverlay } from "../helpers/occOverlay";
import { rehydrateWireRows } from "../../../server/utils/wireProjection.js";
import { requestForceSync, commitForceSync, markOperationWrite, requestEditorAdopt } from "../helpers/editorSyncSignal";
import { startLoadDiag, markLoad, timeLoad, loadDiagLine } from "../helpers/loadDiag";
import { whenStagedFirstRelease } from "../helpers/stagedMount";
import { buildReverseMap, findGridPanelOcc } from "../helpers/occurrenceHelpers";
import { migrateFieldOptionsSource, needsMigration } from "./migrateFieldOptionsSource";
import { analyzeAllOperations } from "../helpers/operationIntrospection";
import { persistAuth, clearAuth } from "../helpers/authStorage.js";
import { occurrenceDisplayLabel } from "../helpers/occurrenceLabel.js";
import { loadBootSnapshot, saveBootSnapshot } from "../helpers/bootSnapshot.js";
import { applyViewOverlay, recordViewPage } from "../helpers/bootViewOverlay";
import { isSnapshotMode, setSnapshotMode } from "./snapshotMode.js";
import { incomingGridPatch, isLocalLayout, currentPanelIds } from "../helpers/localLayout.js";
import { isPassiveWindow } from "../helpers/passiveWindow.js";
import { getWindowId } from "../helpers/windowId.js";
import { applyWindowLayout, readWindowLayout, incomingPanelUpdate, phoneSharesRowsCols, PHONE_SHARED_GRID_KEYS } from "../helpers/windowLayout.js";

/**
 * Module-level bridge so CommitHelpers can fire operations immediately
 * after optimistic dispatch (no server round-trip needed).
 */
// What an echoed occurrence changed, for the feed scheduler: "none", "all", or the field ids whose value/flow moved.
// Bookkeeping keys (timestamps, ack stamps) are not changes a feed can read.
const ECHO_BOOKKEEPING = new Set(["updatedAt", "fieldUpdatedAt", "timestamp", "_id", "__v", "createdAt"]);
export function echoFeedScope(incoming, prev, gridNow = null) {
  // Every write is broadcast to all of the user's tabs: a row of ANOTHER grid can be in none of this grid's feeds
  // (feedSync never pulls across grids). Measured: a poms tab's tracker updates made a rebuild tab re-scan all 59 feeds.
  if (gridNow && incoming?.gridId && String(incoming.gridId) !== String(gridNow)) return "none";
  if (!prev) return "all";
  const fieldIds = [];
  let filterMoved = false;
  for (const k of Object.keys(incoming || {})) {
    if (k === "id" || ECHO_BOOKKEEPING.has(k)) continue;
    // Text, label and meta are not read by any feed (conditions read fields, _ancestors, parentId) — 2026-11-22: the
    // echo of each tracker's label write asked for a pass over every feed on a date step.
    if (k === "textmap" || k === "label" || k === "meta") continue;
    // A filter set ON this row changes only the feeds owned at or under it (2026-11-11).
    if (k === "filterOverride" || k === "filterNavConfig") {
      if (JSON.stringify(incoming[k] ?? null) !== JSON.stringify(prev[k] ?? null)) filterMoved = true;
      continue;
    }
    if (k === "fields") {
      const a = incoming.fields || {}, b = prev.fields || {};
      for (const fid of new Set([...Object.keys(a), ...Object.keys(b)])) {
        if (JSON.stringify(a[fid]?.value ?? null) !== JSON.stringify(b[fid]?.value ?? null)
          || (a[fid]?.flow ?? null) !== (b[fid]?.flow ?? null)) fieldIds.push(fid);
      }
      continue;
    }
    // The server spells an empty key out as null; a copy thinned on the wire has no key at all. Both are "absent"
    // (2026-12-16: every show row the TV sync re-stamped read as a structural change, four whole passes per load).
    if (JSON.stringify(incoming[k] ?? null) !== JSON.stringify(prev[k] ?? null)) return "all";
  }
  if (filterMoved) return fieldIds.length ? "all" : { underIds: [incoming.id] };
  return fieldIds.length ? fieldIds : "none";
}

export const operationsBridge = { fireOperations: null, fireOperationsBatch: null, updateLocalOcc: null, removeLocalOcc: null, getLocalOcc: null, findOcc: null, getParentsListing: null, getLocalMod: null, getFilterContext: null, getLinkedOccs: null, getAncestorChain: null, applyEffect: null, requestUserInput: null, importText: null, readFileText: null, beginDropBatch: null, endDropBatch: null, runDropBatch: null, beginInteraction: null, endInteraction: null, markDerivedOcc: null, scheduleFeedSync: null };

// Pure decision half of the SET_FILTER effect, so it can be tested without a
// socket. `filterNavState` drives the nav WIDGET; `grid.activeFilterValues`
// drives the filter CASCADE (isOccurrenceVisible) — an op must write BOTH or it
// moves the date display without actually filtering anything.
// Returns null when there is nothing to do; the no-op guard is what keeps an
// onLoad op from looping on its own write.
export function applySetFilterEffect(effect, state) {
  const key = effect?.filterId || effect?.fieldId;
  if (!key) return null;
  const value = effect.value;
  const currentNav = state?.filterNavState?.[key];
  const currentGrid = state?.grid?.activeFilterValues?.[key];
  const gridMatches = currentGrid === value
    || (currentGrid && typeof currentGrid === "object" && currentGrid.value === value);
  if (currentNav === value && gridMatches) return null;
  return {
    navValue: { key, value },
    gridPatch: { activeFilterValues: { ...(state?.grid?.activeFilterValues || {}), [key]: value } },
    gridId: state?.grid?._id || null,
  };
}

// ── id-map cache, keyed on the SOURCE ARRAY's identity ──────────────────────
// The reducer swaps `state.fields` / `state.modules` for a new array on every
// write, so array identity IS the version — no invalidation to get wrong, and
// a WeakMap lets a superseded array be collected. Used by the transaction-toast
// path, which was rebuilding these maps on every single transaction (51 of them
// for one `Completed` toggle on poms grid, over 6,557 modules each time).
const _byIdCache = new WeakMap();
export function byIdCached(arr) {
  if (!Array.isArray(arr)) return {};
  const hit = _byIdCache.get(arr);
  if (hit) return hit;
  const out = {};
  for (const x of arr) if (x?.id) out[x.id] = x;
  _byIdCache.set(arr, out);
  return out;
}

export function bindSocketToStore(socket, dispatch, stateRef = { current: {} }) {
  // Wrap dispatch to tag all socket-originated actions
  // This prevents BroadcastChannel from re-broadcasting server events
  const socketDispatch = (action) => dispatch({ ...action, _fromSocket: true });

  // Local occurrence cache — updated synchronously on each occurrence event,
  // BEFORE React re-renders stateRef.current. Used by fireOperations so that
  // onChange operations always see the latest occurrence values even when the
  // React render cycle hasn't completed yet.
  // ── THE LOCAL OVERLAY AND ITS ONE CACHED MERGE ───────────────────────────
  // The decision lives in `helpers/occOverlay.js` — see that file for the 8.3
  // million property copies this removes and for why it is a write chokepoint
  // rather than a fingerprint. READS still go straight to `localOccsById`;
  // every WRITE must go through setLocalOcc / dropLocalOcc / resetLocalOccs, and
  // `occOverlayChokepoint.test.js` greps this file to keep it that way.
  const _occOverlay = makeOccOverlay();
  const localOccsById = _occOverlay.map;
  // Every local write records which fields CHANGED, on this tab's clock, against the copy it replaces —
  // a sliced sweep's stale-write check reads it (helpers/staleSweep).
  const setLocalOcc = (id, occ) => { noteFieldWrites(id, localOccsById[id] ?? _cachedBaseOccsById?.[id], occ); return _occOverlay.set(id, occ); };
  const dropLocalOcc = (id) => _occOverlay.drop(id);
  const resetLocalOccs = () => _occOverlay.reset();
  const mergedOccsOverlay = (base) => _occOverlay.merged(base);

  // ── EXECUTOR CYCLE BREAKER (2026-05-25) ───────────────────────────────────
  // Durable suppression set for occurrences CREATED or DELETED by operation
  // effects (CREATE_ITEM / DELETE_ITEM / REMOVE_OCCURRENCE). Such derived-data
  // CRUD must NEVER re-fire OccurrenceCreateOp / OccurrenceDeleteOp on the
  // server's echo — the producing op already ran (and any downstream op saw
  // the effect synchronously in the same runMatchingOperations sweep via the
  // liveOccs overlay), so the echo would only re-trigger mirror ops and feed
  // the cascade.
  //
  // This complements two existing guards that each have a blind spot:
  //   - setOpApplyingEffects (operationExecutor): covers the SYNCHRONOUS
  //     nested-fire path only — an op can't re-trigger while its own effect
  //     batch is applying.
  //   - optimisticFiredSet (below): dedups echoes, but on a 5s timer. When
  //     deleteOccurrence's rAF-deferred MeasureOps stretch a rebuild across
  //     many frames (35s+ in the toolkit-drop freeze), that timer expires
  //     between chunks and the echo re-fires — the async leak.
  // opEmittedOccIds is cleared on echo ARRIVAL (its natural lifecycle), with a
  // long 60s fallback sweep only to bound memory if an echo never lands
  // (offline). It does NOT expire mid-storm, so it closes the async leak
  // regardless of how long the cascade runs.
  const opEmittedOccIds = new Set();
  // Boot snapshot bookkeeping (see BOOT SNAPSHOT below).
  let realFullStateSeen = false;
  let unbound = false;
  // ── FEED SYNC SCHEDULER (2026-07-07) ──────────────────────────────────────
  // Debounced full-grid feed reconciliation (helpers/feedSync.js). Runs after
  // full_state settles, after filter changes, and after occurrence CRUD
  // bursts — the trigger surface the old Table:/Canvas: Build ops declared,
  // covered once here. Idempotent + zero-write when nothing changed, so an
  // eager schedule is cheap and the mint→echo→schedule chain self-quiets.
  //
  // ── ONE TAB SYNCS (server services/feedLeader.js) ──────────────────────────
  // The same leader also runs the NavigationOps for a date change that came
  // from no tab (see onGridUpdated).
  // Every open tab used to materialise the same feeds: each minted its OWN
  // copies, the others received them as duplicates and swept them, back and
  // forth on every date step (prod, 2026-09-19). The server names one leader
  // per user+grid over `feed_leader`; the others just receive its copies.
  // A tab leads until told otherwise, and a DISCONNECTED tab always syncs for
  // itself (its writes queue offline; the leader sweeps any duplicate on
  // reconnect). A tab embedded in an iframe never assumes the lead.
  const _inFrame = (() => { try { return typeof window !== "undefined" && window !== window.parent; } catch (_) { return true; } })();
  let _isSyncLeader = !_inFrame;
  let _claimedOnJoin = false;
  const _claimFeedLead = () => {
    if (_inFrame || !socket?.connected) return;
    socket.emit("feed_claim");
  };
  const onFeedLeader = ({ leaderSocketId } = {}) => {
    const was = _isSyncLeader;
    _isSyncLeader = !leaderSocketId || leaderSocketId === socket.id;
    // The first announcement after joining: a tab that was just opened is the
    // one in use, so it takes the lead. Only ONCE — claiming on every
    // announcement would ping-pong between two focused devices forever.
    if (!_isSyncLeader && !_claimedOnJoin && typeof document !== "undefined" && document.visibilityState === "visible") {
      _claimedOnJoin = true;
      _claimFeedLead();
    }
    if (_isSyncLeader && !was) scheduleFeedSync();
  };
  const onFeedClaimEvent = () => {
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    _claimFeedLead();
  };
  if (typeof window !== "undefined") window.addEventListener("focus", onFeedClaimEvent);
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onFeedClaimEvent);
  const onSocketConnectFeed = () => { _claimedOnJoin = false; };
  socket.on("feed_leader", onFeedLeader);
  socket.on("connect", onSocketConnectFeed);

  let _feedSyncTimer = null;
  // What the pending pass must cover: "all", or a Set of field ids when every request since the last pass was a
  // field write (helpers/feedSync.feedMayReadFields). Any unscoped request widens it to "all".
  let _feedSyncScope = null;
  // A pass runs synchronously, so a request made DURING one is the pass's own writes asking again: a mint tags its
  // source (assignLinkedGroup) and a relist rewrites the parent's list, both through updateOccurrence. Each woke a
  // whole new pass that found nothing: three passes per date step on poms grid, ~1.5s (2026-11-06).
  let _feedPassRunning = false;
  // A scoped request names fields (a field write: feeds reading them) and/or occurrences (a filter change there:
  // feeds owned at or under them, since a feed applies its owner's effective filter). Scopes union; "all" wins.
  const scheduleFeedSync = (delay = 300, { fieldIds = null, underIds = null } = {}) => {
    if (_feedPassRunning) return;
    if ((fieldIds?.length || underIds?.length) && _feedSyncScope !== "all") {
      if (!_feedSyncScope) _feedSyncScope = { fields: new Set(), under: new Set() };
      for (const f of fieldIds || []) if (f) _feedSyncScope.fields.add(f);
      for (const u of underIds || []) if (u) _feedSyncScope.under.add(u);
    } else {
      // `window.__feedDiag` names who asked for a whole pass — the expensive kind.
      if (typeof window !== "undefined" && window.__feedDiag === true) console.log("[feedDiag] whole pass asked by", new Error().stack.split("\n").slice(2, 10).map((l) => l.trim()).join(" < "));
      _feedSyncScope = "all";
    }
    if (_feedSyncTimer) clearTimeout(_feedSyncTimer);
    _feedSyncTimer = setTimeout(() => {
      _feedSyncTimer = null;
      if (isSnapshotMode()) return;
      if (isPassiveWindow()) return;
      if (!_isSyncLeader && socket?.connected) return;
      // Taken after the early returns: a skipped pass leaves its fields in the scope, which only widens the next pass.
      const scope = _feedSyncScope;
      _feedSyncScope = null;
      // NOT ON HALF A GRID. Until the second message lands, the rows of every page nobody is looking at are missing,
      // and a feed would sweep the copies whose sources it cannot see yet. The load sweep schedules this once the rest
      // is in (and the fallback does too if it never comes).
      if (stateRef.current?.awaitingDeferred && pendingFullState) return;
      try {
        const state = stateRef.current || {};
        const gridNow = state.gridId || state.grid?._id || null;
        const occs = {};
        for (const o of state.occurrences || []) if (o?.id) occs[o.id] = o;
        // THE OVERLAY OUTLIVES A GRID SWITCH. `resetLocalOccs()` runs in the
        // DEFERRED load sweep (rAF + staged release + 50ms), while the new
        // full_state has already swapped `state.gridId`. A sync firing in that
        // window paired THIS grid's id with the PREVIOUS grid's occurrences and
        // minted feed copies into a grid they do not belong to — 87 of them on a
        // brand-new grid, 2026-09-21, invisible because their parent lives in the
        // grid we left. Entries that name no grid are local mints belonging to the
        // current one, so only an explicit disagreement is dropped.
        for (const id in localOccsById) {
          const o = localOccsById[id];
          if (!o) continue;
          if (gridNow && o.gridId && o.gridId !== gridNow) continue;
          occs[id] = o;
        }
        const mods = {};
        for (const m of state.modules || []) if (m?.id) mods[m.id] = m;
        _feedPassRunning = true;
        try {
          syncAllFeeds({ state, occurrencesById: occs, modulesById: mods, dispatch, socket,
            onlyFieldIds: scope && scope !== "all" ? [...scope.fields] : null,
            onlyUnderIds: scope && scope !== "all" ? [...scope.under] : null });
        } finally { _feedPassRunning = false; }
      } catch (e) {
        console.warn("[feedSync] pass failed:", e);
      }
    }, delay);
  };

  // An echoed row asks feeds to re-sync only for what it CHANGED: field values alone → the feeds reading those fields
  // (an edit's echoes asked for a pass over all 59 feeds, ~2s at 4x, 2026-11-04). Unknown row or any other key → all.
  const scheduleFeedSyncForEcho = (incoming, prev) => {
    const st = stateRef.current || {};
    const scope = echoFeedScope(incoming, prev ?? _cachedBaseOccsById?.[incoming.id], st.gridId || st.grid?._id || null);
    if (scope === "none") return;
    if (scope === "all" && typeof window !== "undefined" && window.__feedDiag === true) {
      console.log("[feedDiag] echo changed", prev ? Object.keys(incoming).filter((k) => k !== "fields" && JSON.stringify(incoming[k]) !== JSON.stringify(prev[k])).join(",") : "(row unknown here)", incoming.id);
    }
    scheduleFeedSync(300, scope === "all" ? {} : Array.isArray(scope) ? { fieldIds: scope } : scope);
  };

  const _markOpEmitted = (id) => {
    if (!id) return;
    opEmittedOccIds.add(id);
    setTimeout(() => opEmittedOccIds.delete(id), 60000);
  };

  // ======================================================
  // FULL STATE HYDRATE
  // ======================================================
  function onFullState(payload = {}) {
    // A BOOT SNAPSHOT (helpers/bootSnapshot) comes through here too, flagged, and only draws:
    // no writes, no sweep, no deferred request. The first REAL full_state ends snapshot mode.
    const fromSnapshot = !!payload.__fromSnapshot;
    if (!fromSnapshot) { realFullStateSeen = true; setSnapshotMode(false); }
    // PUT THE HOISTED CONSTANTS BACK FIRST. `gridId`/`userId` are identical on
    // every row, so they travel once on the envelope (server/utils/
    // wireProjection.js) — 1.24MB on the catalogue alone. Restoring them here,
    // before anything else reads the payload, is what lets all 34 reader sites
    // stay exactly as they were.
    payload = {
      ...payload,
      occurrences: rehydrateWireRows(payload.occurrences, payload.occurrencesHoisted),
      modules: rehydrateWireRows(payload.modules, payload.modulesHoisted),
    };
    const tFS0 = performance.now();
    startLoadDiag();
    const markFS = (label) => console.log(`[full_state-client] +${Math.round(performance.now() - tFS0)}ms ${label}`);
    console.log("[socket] full_state received:", payload);

    // persist selection
    if (payload.gridId) {
      localStorage.setItem("moduli-gridId", payload.gridId);
    }

    const migratedFields = (payload.fields || []).map(f => {
      if (!needsMigration(f)) return f;
      const migrated = migrateFieldOptionsSource(f);
      if (!fromSnapshot) safeEmit(socket, "update_field", { field: migrated });
      return migrated;
    });
    payload = { ...payload, fields: migratedFields };
    // Writes queued while the grid was a boot snapshot (or offline) are not in this payload yet;
    // take them in so the screen keeps them and the sweep computes from them. The queue itself
    // is still flushed to the server after the sweep.
    if (!fromSnapshot) payload = applyQueuedEditsToPayload(payload, peekOfflineQueue());
    // This window's own layout (which panels, which pages, the split, the date) over the server's last-written one.
    payload = applyWindowLayout(payload, readWindowLayout(payload.gridId), { phoneShared: phoneSharesRowsCols(payload.grid) });

    timeLoad("dispatch", () => socketDispatch({ type: ActionTypes.FULL_STATE, payload }));

    // The replacement state is in the store now, so a pending undo force-sync
    // can be released: mounted editors re-render with the reverted content AND
    // the bumped token, and accept it despite their echo guards. No-op unless
    // an undo/redo actually requested one.
    commitForceSync();

    // Initialize ephemeral filter nav values from each occurrence's filter defaultNavValue.
    // All date strings are LOCAL-tz YYYY-MM-DD. `toISOString().slice(0,10)` returns the
    // UTC day, which rolls over after local-evening anywhere west of UTC and silently
    // resolves "today" → tomorrow (or yesterday) — the bug this app keeps hitting.
    const navMap = {};
    const now = new Date(); now.setHours(0, 0, 0, 0);
    const localDay = (d) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const resolveDefault = (defaultNavValue) => {
      if (!defaultNavValue || defaultNavValue === "today") return localDay(now);
      if (defaultNavValue === "startOfWeek") {
        const d = new Date(now);
        const dow = d.getDay();
        d.setDate(d.getDate() - (dow === 0 ? 6 : dow - 1));
        return localDay(d);
      }
      if (defaultNavValue === "startOfMonth") {
        return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
      }
      return defaultNavValue;
    };
    for (const occ of payload.occurrences || []) {
      for (const f of (occ.filters || [])) {
        if (f.id && f.showNav) navMap[f.id] = resolveDefault(f.defaultNavValue);
      }
    }
    timeLoad("filterNav", () => dispatch(initFilterNavAction(navMap)));

    // Bootstrap grid.activeFilterValues for nav-driven conditions on the
    // active named filter. The seed leaves activeFilterValues:{} so the
    // value resolves to local-tz today on every load (the comment-blessed
    // pattern — pre-seeded literals would bake in the seed day). filterNavState
    // (above) drives what the nav WIDGET displays; activeFilterValues drives
    // what the filter CASCADE reads. Without this, on a fresh load the widget
    // shows "today" but isOccurrenceVisible's rightVal is undefined → the date
    // condition skips → all dates show, regardless of what the widget claims.
    // Only fills missing fieldIds — never overwrites an explicit user-set
    // value (so toolbar navs persist across reloads as expected).
    const grid = payload.grid;
    if (grid?.namedFilters?.length) {
      const activeFilter = grid.namedFilters.find(f => f.id === grid.activeFilterId);
      const navConditions = (activeFilter?.conditions || []).filter(c => c?.isNav && c?.fieldId);
      if (navConditions.length) {
        const existing = grid.activeFilterValues || {};
        const patch = { ...existing };
        let changed = false;
        // A bare string value is treated as `{value: <string>, unit: "day"}` —
        // both shapes count as "set" for bootstrap purposes.
        const hasValue = (v) => v != null && v !== "" && (typeof v !== "object" || v.value);
        for (const c of navConditions) {
          if (!hasValue(existing[c.fieldId])) {
            patch[c.fieldId] = localDay(now);
            changed = true;
          }
        }
        if (changed) {
          dispatch(updateGridAction({ gridId: grid._id || payload.gridId, grid: { activeFilterValues: patch } }));
          // Persist to server so a subsequent load (or another tab) sees the
          // bootstrapped value rather than re-bootstrapping each time.
          // THE KEY IS `grid`, NOT `patch` — see the SET_FILTER emit below.
          if (!fromSnapshot) safeEmit(socket, "update_grid", { gridId: grid._id || payload.gridId, grid: { activeFilterValues: patch } });
        }
      }
    }

    markFS(`reducer dispatched (${(payload.occurrences || []).length} occs, ${(payload.modules || []).length} mods)`);
    if (fromSnapshot) return;
    scheduleSnapshotSave(payload);

    // ── AN EARLY SAMPLE, because a session can end before the sweep does ─────
    //
    // The first capture attempt produced NOTHING: the tab reached `full_state`,
    // took the deferred chunks and disconnected before `effects:end`, which is
    // where the only other sample is emitted. On this device that point is
    // 15-20s in, so any load the user does not sit through reports nothing at
    // all — and "no line" is indistinguishable from "the instrument is broken".
    // This one costs a socket frame and lands before anything can go wrong.
    setTimeout(() => {
      try {
        const line = loadDiagLine("load:early");
        if (line) safeEmit(socket, "save_scroll_diag", { line, ua: typeof navigator !== "undefined" ? navigator.userAgent : "" });
      } catch { /* a diagnostic must never break the load it measures */ }
    }, 2500);

    // PROGRESSIVE LOAD: the server sends the working surfaces first and the
    // artifact catalogue immediately behind it (server/utils/splitFullState.js —
    // 16.15 MB of a 28.74 MB payload was songs/albums/bookmarks/artists). The
    // grid has already painted from the dispatch above; the LOAD SWEEP waits, so
    // every op still sees the complete grid exactly as it did before.
    if (payload.deferredCount > 0) {
      pendingFullState = payload;
      // A grid switch must not merge the previous grid's held chunks into the
      // new one — the gridId guard in `onFullStateRest` only covers chunks that
      // arrive AFTER this point.
      restChunks = null;
      sweptOnPartial = null; sweptPartialIds = null;
      earlyPass = null;
      catalogueOpSet = Array.isArray(payload.catalogueOpIds) ? new Set(payload.catalogueOpIds) : null;
      restWaitStartedAt = 0;
      // The 15s below is the SERVER's time to send the rest, so it starts when the request goes out — after the
      // paint. Started here, a page busy for 15s before it could even ask (a date change at first paint: the request
      // left at 37s) gave up with nothing received and ran the load on half the grid (2026-11-06). This longer timer
      // only covers a tab whose request never goes out (a hidden tab runs no animation frame).
      armRestFallback(REST_REQUEST_GRACE_MS);
      // ASK FOR THE REST ONLY ONCE THE GRID HAS PAINTED. Pushed in the same tick
      // instead, the catalogue's frames arrive back to back and their PARSE
      // competes with the very frame this split exists to free — measured, 16.73
      // MB was already received by first paint. `afterPaint` is rAF THEN a
      // macrotask, because a rAF callback still runs before the paint (the trap
      // the textblock-mint work paid for).
      afterPaint(() => {
        safeEmit(socket, "request_full_state_rest", { gridId: payload.gridId });
        if (pendingFullState === payload) armRestFallback();
      });
      return;
    }
    runLoadSweep(payload);
  }

  // ── The deferred half ──────────────────────────────────────────────────────
  //
  // FAIL OPEN, and that is the important half: if the rest never arrives the
  // sweep must still run. An op sweep that never fires is a grid whose trackers,
  // schedule build and feeds all silently stop — far worse than one that ran
  // without the media catalogue.
  let pendingFullState = null;
  let restFallbackTimer = null;
  const REST_FALLBACK_MS = 15000;
  const REST_REQUEST_GRACE_MS = 60000;
  const REST_LATE_MS = 2000;
  const REST_GIVE_UP_MS = 180000;
  let restWaitStartedAt = 0;
  // The payload a fallback swept before the rest arrived. The late chunks are added to it and the load sweep runs
  // again over the whole grid when the last lands: the first pass ran on half a grid (a day's Schedule column was
  // never built, 2026-11-06). The builders find what exists, so the second pass only adds what was missing.
  let sweptOnPartial = null;
  // The rows the half-grid pass started from: one of them missing from the overlay afterwards was deleted by it.
  let sweptPartialIds = null;

  // ── THE EARLY PASS (2026-11-14) ────────────────────────────────────────────────────────────────────────────────────
  // The rest arrives in two tiers (server emitDeferred): every row that is not an artifact, then the catalogue. The
  // chunk ending the first tier carries `opsReady`; then every load operation the server did not list in
  // `catalogueOpIds` runs, instead of waiting ~10s for songs and episodes. The rest run once everything is in, together
  // with any early operation that looked up a row still on its way. User: "split them by what they read".
  let catalogueOpSet = null;
  let earlyPass = null; // { done: Promise, misses: Set, snapshotIds: Set }
  const EARLY_WAIT_MS = 30000;
  const EARLY_PASS_ON = () => { try { return globalThis.localStorage?.getItem("moduli-earlyPass") !== "0"; } catch { return true; } };
  const afterEarly = (ep) => Promise.race([ep.done, new Promise((r) => setTimeout(r, EARLY_WAIT_MS))]);
  function startEarlyPass() {
    flushRestChunks({ partial: true });
    const p = pendingFullState;
    const snapshot = { ...p, occurrences: (p.occurrences || []).slice(), modules: (p.modules || []).slice() };
    const misses = new Set();
    markLoad("ops:early");
    earlyPass = {
      misses,
      snapshotIds: new Set(snapshot.occurrences.map((o) => o?.id).filter(Boolean)),
      done: runLoadSweep(snapshot, { skipIds: catalogueOpSet, earlyMisses: misses, diagTag: "load:early-ops" }),
    };
  }
  /** After the early pass: the catalogue operations, and any that missed a row, over everything plus what it wrote. */
  function runAfterEarly(ep, payload) {
    void afterEarly(ep).then(() => {
      const again = new Set([...(catalogueOpSet || []), ...ep.misses]);
      if (ep.misses.size) console.log(`[full_state] ${ep.misses.size} early operation(s) looked up a row that had not arrived — running them again`);
      sweptPartialIds = ep.snapshotIds;
      runLoadSweep(withRowsSinceLoad(payload), { onlyIds: again });
    });
  }

  // ── THE CATALOGUE IS ONE STORE WRITE, NOT ONE PER CHUNK ───────────────────
  //
  // The server splits the deferred half into 4 x 4,000 so a single 16 MB frame
  // does not simply move the stall from parse to inflate
  // (socketHandlers/state.js). That is a decision about the WIRE — and it was
  // also driving four STORE writes, each of which swaps `state.occurrences`
  // identity and therefore re-renders every option-resolving field pill on
  // screen. Measured on prod at the tablet's viewport, and the chunks land at
  // 5.2-6.8s — AFTER the grid is up, which is when the user reports the
  // choppiness starting:
  //
  //     chunk 1   448 renders   (210 container + 223 field)
  //     chunk 2   235 renders   (223 field)
  //     chunk 3   235
  //     chunk 4   235
  //
  // Nothing on screen places these rows, and FULL_STATE_REST is strictly
  // additive, so the store cannot tell four writes from one. The chunks are
  // held and dispatched together when the last arrives.
  //
  // IT MUST FAIL OPEN, and that is the half worth guarding: if `done` never
  // comes, whatever DID arrive is still dispatched by the fallback below.
  // Holding the catalogue forever is a worse failure than the three re-renders
  // this removes. Held entries are references to the objects already retained
  // by `pendingFullState`, so this costs a pair of arrays and no copies.
  let restChunks = null;

  function flushRestChunks({ partial = false } = {}) {
    if (!restChunks) return;
    const payload = partial ? { ...restChunks, partial: true } : restChunks;
    restChunks = null;
    if (payload.occurrences.length || payload.modules.length || Object.keys(payload.textmaps || {}).length) {
      socketDispatch({ type: ActionTypes.FULL_STATE_REST, payload });
    }
  }

  function armRestFallback(ms = REST_FALLBACK_MS) {
    if (restFallbackTimer) clearTimeout(restFallbackTimer);
    const armedAt = Date.now();
    restFallbackTimer = setTimeout(() => {
      restFallbackTimer = null;
      // A TIMER THAT FIRES LATE MEANS THE PAGE WAS BUSY, NOT THAT THE SERVER WENT QUIET. The server sends every chunk
      // the moment it is asked; on a busy page (a date change during the load) they sit in the socket's queue behind
      // the work, and this timer can win the race to the main thread. Sweeping then ran the load on half the grid and
      // produced ~2,900 changes (measured 2026-11-06: the Schedule spun ~80s). So: late, or the socket is down (a
      // reconnect sends a fresh full_state) — wait another round, up to REST_GIVE_UP_MS in all.
      const late = Date.now() - armedAt > ms + REST_LATE_MS;
      const down = socket && socket.connected === false;
      if (pendingFullState && (late || down) && Date.now() - (restWaitStartedAt || armedAt) < REST_GIVE_UP_MS) {
        if (!restWaitStartedAt) restWaitStartedAt = armedAt;
        armRestFallback(ms);
        return;
      }
      restWaitStartedAt = 0;
      // Fail open on BOTH halves: the rows that arrived reach the store even
      // though `done` did not, and the sweep runs without the rest.
      const held = restChunks?.occurrences?.length || 0;
      flushRestChunks();
      if (!pendingFullState) return;
      console.warn(`[full_state] deferred chunks never completed — dispatched ${held} held occurrence(s) and running the load sweep anyway`);
      const p = pendingFullState; pendingFullState = null;
      sweptOnPartial = p;
      if (earlyPass) { const ep = earlyPass; earlyPass = null; runAfterEarly(ep, p); return; }
      sweptPartialIds = new Set((p.occurrences || []).map((o) => o?.id).filter(Boolean));
      runLoadSweep(p);
    }, ms);
  }

  function onFullStateRest(rest = {}) {
    // Same restore as onFullState, and for the same reason — every chunk of the
    // catalogue arrives stripped of its two constant columns.
    rest = {
      ...rest,
      occurrences: rehydrateWireRows(rest.occurrences, rest.occurrencesHoisted),
      modules: rehydrateWireRows(rest.modules, rest.modulesHoisted),
    };
    // ── ATTRIBUTE THE CATALOGUE, which is now the largest item on a load ─────
    //
    // `ops:start=9,667ms` and a 2.9s task at 3.2s say the deferred half owns
    // most of what is left, but not WHICH part: arriving, being merged, or the
    // one store write and its render fan-out. Those have different fixes — a
    // smaller payload helps the first two and does nothing for the third — so
    // the next design decision waits on this split rather than on a guess.
    markLoad("rest:chunk", { n: rest.occurrences?.length || 0, done: !!rest.done });
    // A late chunk for a grid the user has already navigated away from must not
    // be merged into the new one.
    if (rest.gridId && pendingFullState?.gridId && rest.gridId !== pendingFullState.gridId) return;
    if (rest.gridId && sweptOnPartial?.gridId && rest.gridId !== sweptOnPartial.gridId) return;
    // The same guard for the held chunks, which outlive `pendingFullState` once
    // the fallback has fired: a late chunk for another grid must not be merged.
    if (rest.gridId && restChunks?.gridId && rest.gridId !== restChunks.gridId) return;

    // A chunk is progress, not a stall: the fallback below is for a rest that never comes, and on a throttled phone the
    // chunks were still landing 17-30s after full_state — past the 15s it used to run the load sweep on half a grid.
    if (pendingFullState && !rest.done) armRestFallback();

    // Hold this chunk rather than dispatching it — one store write for the
    // whole catalogue (see above).
    if (!restChunks) restChunks = { gridId: rest.gridId, occurrences: [], modules: [], textmaps: {} };
    if (rest.occurrences?.length) restChunks.occurrences = restChunks.occurrences.concat(rest.occurrences);
    if (rest.modules?.length) restChunks.modules = restChunks.modules.concat(rest.modules);
    // The text of pages nobody had open (server holdBackText) — merged by the reducer into rows that have none yet.
    if (rest.textmaps) Object.assign(restChunks.textmaps, rest.textmaps);

    // Accumulate onto the pending payload so the sweep below sees the WHOLE
    // grid — the executor builds its maps from this object, not from the store.
    const target = pendingFullState || sweptOnPartial;
    if (target) {
      // The load sweep reads this object, so it gets the held text too (fresh row objects — the store's are not
      // mutated in place).
      if (rest.textmaps && Object.keys(rest.textmaps).length) {
        target.occurrences = target.occurrences.map((o) =>
          (o && rest.textmaps[o.id] !== undefined && (o.textmap == null || o.textHeld) ? { ...o, textmap: rest.textmaps[o.id], textHeld: undefined } : o));
      }
      if (rest.occurrences?.length) target.occurrences = target.occurrences.concat(rest.occurrences);
      if (rest.modules?.length) target.modules = target.modules.concat(rest.modules);
    }
    // On by default; `localStorage moduli-earlyPass=0` turns it off. (It was switched off for an hour on 2026-11-14,
    // blamed for a reload loop that turned out to be the unpaced rest starving the heartbeat on a slow link.)
    if (EARLY_PASS_ON() && rest.opsReady && !rest.done && pendingFullState && catalogueOpSet && !earlyPass) startEarlyPass();
    if (!rest.done) return;

    // Dispatch BEFORE the sweep, which is the order the per-chunk version had:
    // every chunk was in the store by the time the final one ran the sweep.
    markLoad("rest:complete");
    flushRestChunks();
    markLoad("rest:dispatched");
    if (restFallbackTimer) { clearTimeout(restFallbackTimer); restFallbackTimer = null; }
    restWaitStartedAt = 0;
    const p = pendingFullState;
    pendingFullState = null;
    if (p) {
      if (earlyPass) { const ep = earlyPass; earlyPass = null; runAfterEarly(ep, p); return; }
      runLoadSweep(p); return;
    }
    if (sweptOnPartial) {
      const whole = sweptOnPartial; sweptOnPartial = null;
      console.warn("[full_state] the rest arrived after the fallback — running the load sweep again over the whole grid");
      runLoadSweep(withRowsSinceLoad(whole));
    }
  }

  // THE SECOND PASS MUST SEE WHAT THE FIRST ONE MADE. `runLoadSweep` rebuilds its maps from the payload and clears the
  // local overlay, so re-running it on the downloaded payload hides every row the first pass created and every field it
  // wrote — and the builders create them all again (45 duplicate routine items in one day column, 2026-11-06). The
  // payload's rows, then the store's, then the local overlay's (the first pass's own writes, newest) win in that order.
  function withRowsSinceLoad(payload) {
    const byId = new Map();
    for (const o of payload.occurrences || []) { const id = o?.id; if (id) byId.set(id, o); }
    for (const o of stateRef.current?.occurrences || []) if (o?.id && !byId.has(o.id)) byId.set(o.id, o);
    const local = mergedOccsOverlay(null) || {};
    if (sweptPartialIds) for (const id of sweptPartialIds) if (!local[id]) byId.delete(id);
    for (const [id, o] of Object.entries(local)) if (o) byId.set(id, o);
    sweptPartialIds = null;
    const modById = new Map((payload.modules || []).map((m) => [m?.id, m]));
    for (const m of stateRef.current?.modules || []) if (m?.id && !modById.has(m.id)) modById.set(m.id, m);
    return { ...payload, occurrences: [...byId.values()], modules: [...modById.values()] };
  }

  // `opts`: { skipIds | onlyIds } choose which load operations run (operationsById stays whole, so a callee is always
  // found); `earlyMisses` (a Set) marks the EARLY pass — an operation that looks up a row which has not arrived is
  // collected there and its writes are dropped (helpers/operationExecutor watchMisses); `diagTag` names the [load] line.
  // Returns a promise that settles once this pass's effects are applied.
  function runLoadSweep(payload, opts = {}) {
    if (isPassiveWindow()) return Promise.resolve(); // the headset's control panel runs no operations (helpers/passiveWindow)
    let settle;
    const done = new Promise((r) => { settle = r; });
    // Fire onLoad/onNavigation operations after hydration (via microtask so state is updated first)
    const allOperations = payload.operations || [];
    const operations = opts.onlyIds ? allOperations.filter((o) => opts.onlyIds.has(o.id))
      : opts.skipIds ? allOperations.filter((o) => !opts.skipIds.has(o.id))
      : allOperations;
    const fieldsById = {};
    for (const f of payload.fields || []) fieldsById[f.id] = f;
    const operationsById = {};
    for (const o of allOperations) operationsById[o.id] = o;
    // Build occurrencesById from the payload array for the pipeline executor
    // Also repopulate localOccsById so subsequent fireOperations have fresh data
    resetLocalOccs();
    const occurrencesById = {};
    const modulesById = {};
    for (const m of payload.modules || []) { if (m?.id) modulesById[m.id] = m; }
    for (const o of payload.occurrences || []) {
      const id = o.id || o._id?.toString?.();
      if (id) {
        const occ = { ...o, id };
        occurrencesById[id] = occ;
        setLocalOcc(id, occ);
      }
    }
    const hydratedState = { ...stateRef.current, ...payload, occurrencesById, operations, fields: payload.fields || [] };

    // Defer operation execution until after the first paint so the grid renders
    // immediately. rAF then a MACROTASK: a rAF callback still runs before that
    // frame's paint, so a nested rAF only guarantees "a frame later", not "after
    // the pixels landed" — and with the sweep costing 0.5s (2.5s throttled) that
    // difference is the whole wait. Measured with a CDP screencast: the chrome
    // was committed and unpainted for 7.7s because this ran first.
    // ── THE LOAD SWEEP IS THE APP'S OWN BOOKKEEPING, NOT A USER ACTION ────
    //
    // Every write helper opens an action, so each tracker tile this sweep
    // recomputes became its own undo step. Measured on the live grid, a page
    // load with NOTHING clicked: 26-29 transactions on the undo stack, 0
    // derived, one document each — so after a reload Ctrl+Z reverted a tracker
    // recomputation instead of the last thing the user did. A second load
    // immediately after the first still wrote 26, which is the control that
    // rules out the sweep merely catching up on stale state.
    //
    // `runDerived` covers the deferred cascade too: `captureAction` carries
    // the derived scope across the paint boundary exactly as it carries an
    // action id, so the continuation cannot re-open one.
    whenStagedFirstRelease(() => afterPaint(() => runDerived(() => {
      const tOps0 = performance.now();
      // Overlay localOccsById on top of the payload snapshot. Between full_state
      // dispatch and this deferred callback, React's filterNavState useEffect
      // may already have fired a NavigationOp synchronously — that pipeline
      // pass mutates localOccsById with its optimistic CREATE_ITEM stubs.
      // Without this overlay, the onLoad fire below reads stale occurrences
      // and re-creates the same items the NavigationOp pass already created.
      // Both of these were `Object.assign({}, occurrencesById, localOccsById)` —
      // a 42,000-property copy on this path, because at load BOTH maps hold
      // every occurrence on the grid. The notification getter is worse than it
      // looks: it is a CALLBACK, so it rebuilt that merge every time the toast
      // machinery asked for a lookup. A source-mapped profile put this line at
      // 470ms of self time, the largest app frame left in the sweep.
      //
      // Same defect, fourth site today — see helpers/occOverlay.js. Safe to
      // share the cached instance rather than hand out fresh copies: the
      // executor takes its own `liveOccs = { ...context.occurrencesById }`
      // before mutating anything (operationExecutor.js:975), and the toast
      // lookups are reads.
      const overlay = mergedOccsOverlay(occurrencesById);
      markLoad("ops:start", { ops: operations.length });

      // ── THE SWEEP IS SLICED, BECAUSE A FINGER CANNOT INTERRUPT ONE TASK ───
      //
      // This is ~68 pipelines in a single synchronous block. On the device it
      // measured `load:1x2544ms/231fx` — and the drag hold cannot help, because
      // the hold defers fires that have not STARTED. A sweep already running
      // when the finger lands blocks it outright, which is what a 150ms lift
      // timer arriving at 5,268ms (`via=move-late`) reports.
      //
      // Long TASKS are what drop frames, not total work (helpers/sliceWork.js).
      // The sweep is no faster; it is INTERRUPTIBLE, which is the thing the
      // user feels. Both drivers share one generator body, and a test drives
      // the real 68-op fixture through each and asserts byte-identical effects.
      //
      // THE DERIVED SCOPE IS CAPTURED HERE, SYNCHRONOUSLY, while it is still
      // live — `runDerived`'s try/finally restores on RETURN, so a continuation
      // resuming after a yield would run at derivedDepth 0 and every write it
      // causes would open an undo action again. That is 2026-08-27 (3): a page
      // load pushing 26 undo steps, so Ctrl+Z reverted a tracker recomputation
      // instead of the user's last edit. It wraps every op AND the whole
      // continuation below, which the effect loop then re-uses.
      const capturedScope = captureAction();

      const sweepCbs = makeOpNotificationCallbacks(pushTxNotification, () => ({ fieldsById, occurrencesById: mergedOccsOverlay(occurrencesById), modulesById }));
      const onPage = () => runMatchingOperationsSliced(operations, null, null, { state: hydratedState, fieldsById, operationsById, occurrencesById: overlay, modulesById, ...(opts.earlyMisses ? { _earlyMisses: opts.earlyMisses } : {}) },
        sweepCbs, { wrap: (fn) => runInAction(capturedScope, fn) });
      // ── THE SWEEP MAY RUN IN A WORKER (2026-10-14) ───────────────────────────
      // Off the page, so scrolling stays smooth while it computes (measured: 4.5-6s of a phone's main thread).
      // Same executor over a snapshot (helpers/opSweepCore), so the same effects; they are applied below
      // exactly as before. Only when no op needs the page (a prompt, a fetch, a toast); any failure runs it
      // here instead. Its writes were computed from the snapshot, so a field the user changed meanwhile wins.
      // The early pass watches its lookups (a Proxy), which a worker's snapshot cannot carry: it runs here.
      const useWorker = !opts.earlyMisses && sweepWorkerEnabled() && loadSweepWorkerSafe(operations);
      const sweepStartedAt = Date.now();
      const sweep = useWorker
        ? runSweepInWorker({ occurrences: Object.values(overlay), modules: payload.modules || [], fields: payload.fields || [], operations,
            grid: hydratedState.grid, gridId: hydratedState.gridId || hydratedState.grid?._id, folders: hydratedState.folders || [] })
            .then((res) => {
              if (!res) return onPage();
              markLoad("ops:worker", { ms: Math.round(res.ms) });
              for (const r of res.ran) sweepCbs.onSuccess?.(r.name, r.results, r.meta || {});
              for (const e of res.errors) sweepCbs.onError?.(e.name, new Error(e.message));
              return dropStaleFieldWrites(res.updates, sweepStartedAt);
            })
        : onPage();
      void sweep.then((swept) => runInAction(capturedScope, () => {
      // The early pass: an operation that looked up a row still on its way wrote from half a grid — drop its writes;
      // it runs again with the catalogue. So does any operation that wrote into a row a dropped one made
      // (helpers/earlyMisses) — its copies would otherwise reach the server under a parent nobody created.
      const allUpdates = keepEarlyEffects(swept, opts.earlyMisses);
      const tOps1 = performance.now();
      markLoad("ops:end", { ms: +(tOps1 - tOps0).toFixed(1) });
      const displayUpdates = allUpdates.filter(u => !u._effect);
      const effects = allUpdates.filter(u => u._effect);
      console.log(`[full_state-client] runMatchingOperations: ${Math.round(tOps1 - tOps0)}ms — ${operations.length} ops, ${effects.length} effects, ${displayUpdates.length} display updates`);
      // `window.__loadDiag`: which kinds of change the load produced, and on what — the worker path logs no per-op line.
      if (typeof window !== "undefined" && window.__loadDiag) {
        const tally = {};
        for (const e of effects) {
          const k = `${e._effect} ${e.fieldId || e.path || e.field || ""}`.trim();
          tally[k] = (tally[k] || 0) + 1;
        }
        window.__loadEffects = { tally, sample: effects.slice(0, 40) };
      }
      if (displayUpdates.length > 0) {
        dispatch(setComputedValuesAction(displayUpdates));
      }
      // ONE EFFECT MUST NOT TAKE THE REST DOWN.
      //
      // This loop was unguarded, so the FIRST effect to throw silently discarded
      // every effect after it — for the whole load. That is the daily
      // half-built schedule: measured on the live grid 2026-08-20, the day
      // column and its slots were created in one burst at 11:53:34 and stopped
      // dead **18 of 49 in, after 8 seconds**, with the server reporting NO
      // skipped and NO aborted creates. Nothing was lost in flight; the client
      // simply stopped emitting, at the same point every day.
      //
      // Guarding per effect does not fix whatever throws — it stops one failure
      // becoming thirty-one, and it NAMES the effect, which is the thing nobody
      // could see before. A silent partial build is indistinguishable from a
      // slow one; a logged one is a bug report.
      let effectErrors = 0;

      // ── APPLIED IN TIME SLICES, NOT IN ONE TASK ──────────────────────────
      //
      // This loop measured 1,766ms as a SINGLE task, and the grid has already
      // painted by the time it runs — so it looks ready while the main thread is
      // fully committed. The device reported the consequence directly: scrolling
      // then, the main thread was blocked 8,680ms of a 12,117ms gesture. A frame
      // cannot start while a task runs; the same work in 8ms slices drops none.
      // Slightly slower overall, and interruptible, which is what is felt.
      //
      // THE DERIVED SCOPE IS CARRIED ACROSS THE YIELDS, and that is not
      // optional. `runDerived`'s try/finally restores on RETURN, so an async
      // continuation would resume at derivedDepth 0 and every write it made
      // would open an undo action again — which is exactly the 2026-08-27 (3)
      // defect (a page load pushing 26 undo steps, so Ctrl+Z reverted a tracker
      // recomputation instead of the user's last edit). `capturedScope` is
      // taken above the sweep, synchronously, while the scope is still live —
      // the sweep is sliced too now and needs the same carry.

      // ── THE SAME CYCLE GUARD THE NESTED FIRE PATH USES ───────────────────
      //
      // `fireOperations` marks every op that produced effects in a batch as
      // "applying" for the whole application phase, so the writes those effects
      // make cannot re-trigger the ops that just ran. This path — the LOAD
      // sweep, the biggest batch the app ever applies — never got it.
      //
      // Measured on prod against an IDLE page, nobody touching it (2026-08-31):
      //     208 effects applied in 16 slices
      //     29 op sweeps, of which 27 were MeasureOp at depth=1
      //     `[op-fire] depth=1 MeasureOp occ=1ve8fwc6` — the Workouts tracker
      //     tile, re-fired ten times over
      //     3,826 field renders on a page nobody was using
      // On the user's phone the same cascade lands on top of a 3.6s load sweep
      // and is what a scroll in that window is competing with.
      //
      // ONLY ops that produced effects in THIS batch are marked, which is what
      // keeps a legitimate A→B chain working: an op that did not run in the
      // sweep can still be triggered by its effects. That is the nested path's
      // own rule, not a new one.
      //
      // Released in `finally` and AFTER the slices, because this batch is
      // asynchronous — releasing per slice would leave the guard off for the
      // fifteen slices that follow.
      const sweepOpIds = [...new Set(effects.map(e => e._sourceOpId).filter(Boolean))];
      for (const sid of sweepOpIds) setOpApplyingEffects(sid, true);

      // ── OPT-IN: LET THE BUDGET FOLLOW THE DEVICE ────────────────────────
      //
      // The device's load line reads `effects=22166ms` for 236 effects — ~94ms
      // each against a 32ms budget, so every item blows it and the loop yields
      // after each one. That is `sliceWork`'s own documented degeneracy, and
      // each yield additionally ends React's auto-batching window, so every
      // effect gets its own synchronous render on a 24,000-node document.
      //
      // OFF BY DEFAULT and enabled with `?adaptiveSlice=1`, because a change to
      // how the load applies its effects is exactly the class this session has
      // already shipped and reverted once. One capture with the flag against one
      // without is the evidence; the default moves only after that.
      //
      // THE A/B CAME BACK AND IT IS LINEAR IN SLICE COUNT, not in effects:
      //     baseline  212 effects · 38 slices · effects=21,703ms · 571ms/slice
      //     adaptive  210 effects · 19 slices · effects=11,279ms · 594ms/slice
      // Halving the slices halved the time while the per-slice cost stayed put,
      // so the cost is ONE FIXED REACT FLUSH PER SLICE — the loop's budget only
      // ever measures the cheap dispatch, because the render happens when the
      // task ends, outside the window being timed.
      //
      // WHICH VOIDS THE PREMISE OF SLICING THIS LOOP ON THIS DEVICE. 575ms is
      // 11x the 50ms a browser calls a long task, so slicing never produced
      // short tasks — it produced 38 long ones where there could have been one.
      // `mode=none` is the endpoint that tests it.
      // MEASURED ON THE DEVICE, three arms, same grid, same day:
      //
      //     arm        slices   effects=    opsDone=    blocked=   longTasks
      //     sliced        38    21,703ms    36,651ms    33,619ms      116
      //     adaptive      19    11,279ms    24,752ms    22,352ms       80
      //     none           1     2,067ms    15,220ms    11,653ms       30
      //
      // Fitting those gives **~530ms FIXED per flush + ~7.3ms per effect** — so
      // 38 flushes spent 20.2 SECONDS on fixed overhead alone, to apply work
      // that costs about 1.5s. Slicing is one flush per slice, and the flush is
      // a full render pass over the subscribed tree whose cost barely depends on
      // how many effects are in it.
      //
      // SO NOT SLICING IS THE DEFAULT NOW. `sliceWork` exists so no single task
      // blocks a frame — and at 530ms a slice it was never delivering that: 38
      // tasks over the long-task threshold instead of one. The honest trade is
      // ONE ~2s task against 38 x ~575ms, while the grid has been on screen
      // since 104ms. Strictly better, not free.
      //
      // `?effectSlice=sliced` puts the old behaviour back without a deploy, and
      // `?adaptiveSlice=1` selects the middle arm — both kept so this is
      // reversible from the device that measured it.
      let sliceMode = "none";
      try {
        const q = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
        if (window?.__adaptiveSlice === true || q?.get("adaptiveSlice") === "1") sliceMode = "adaptive";
        if (window?.__effectSlice === "sliced" || q?.get("effectSlice") === "sliced") sliceMode = "sliced";
        if (window?.__effectSlice === "none" || q?.get("effectSlice") === "none") sliceMode = "none";
      } catch { /* an unparseable URL is not a reason to change behaviour */ }
      if (typeof window !== "undefined") window.__adaptiveSliceUsed = sliceMode;
      // `Infinity` yields exactly one slice through the existing do/while —
      // no second code path to drift from the one every other caller uses.
      const sliceOpts = sliceMode === "none"
        ? { budgetMs: Infinity }          // one slice, one flush
        : { adaptiveBudget: sliceMode === "adaptive" };

      void runSliced(effects, (eff) => {
        runInAction(capturedScope, () => {
          try {
            applyOperationEffect(eff, hydratedState);
          } catch (err) {
            effectErrors++;
            console.error(
              `[full_state-client] effect ${eff?._effect} threw — continuing with the rest`,
              err, eff,
            );
          }
        });
      }, sliceOpts).finally(() => {
        for (const sid of sweepOpIds) setOpApplyingEffects(sid, false);
      }).then(({ slices }) => {
        if (effectErrors) {
          console.error(`[full_state-client] ${effectErrors} of ${effects.length} effect(s) threw`);
        }
        markLoad("effects:end", { count: effects.length, slices, ms: +(performance.now() - tOps1).toFixed(1) });
        console.log(`[full_state-client] applied ${effects.length} effects in ${Math.round(performance.now() - tOps1)}ms across ${slices} slice(s)`);
        // These wait for the effects: the offline replay lands on top of the
        // sweep's writes, and feeds materialize once its creates have settled.
        flushOfflineQueue(socket);
        scheduleFeedSync(400);
        // ── SHIP THE LOAD TIMELINE, because the device has no console ────────
        //
        // Every `[load]` figure in CLAUDE.md came from a desktop probe, and the
        // device's load runs ~3.3x longer — so the marks that would say WHERE
        // the tail goes have never been read from the machine that has it. The
        // drag captures make that gap concrete: a drag at `sinceLoad=12,727ms`
        // reads `longTasks=89(19,983ms)` — 80% blocked — while `opMs=3,033`
        // accounts for only three of those twenty seconds.
        //
        // TWO SAMPLES, because one at `effects:end` would miss whatever owns
        // the other seventeen: the long-task observer keeps recording, so the
        // second line carries the tail as well as the head.
        const shipLoadLine = (tag) => {
          try {
            const line = loadDiagLine(tag);
            if (line) safeEmit(socket, "save_scroll_diag", { line, ua: typeof navigator !== "undefined" ? navigator.userAgent : "" });
          } catch { /* a diagnostic must never break the load it measures */ }
        };
        shipLoadLine(opts.diagTag || "load");
        if (!opts.diagTag) setTimeout(() => shipLoadLine("load+20s"), 20000);
        settle();
      }, () => settle());
      }), () => settle());
    }), 50));
    return done;
  }


  // ── BOOT SNAPSHOT ──────────────────────────────────────────────────────────
  // Draw the last load's full_state while the real one downloads (helpers/bootSnapshot).
  // Never in a preview iframe, never once the real state has arrived.
  if (!_inFrame) {
    const snapUser = localStorage.getItem("moduli-userId");
    const snapGrid = localStorage.getItem("moduli-gridId");
    if (snapUser && snapGrid) {
      loadBootSnapshot(snapUser, snapGrid).then((snap) => {
        if (!snap || realFullStateSeen || unbound) return;
        setSnapshotMode(true);
        try { onFullState({ ...applyViewOverlay(snap), __fromSnapshot: true }); }
        catch (e) { console.warn("[bootSnapshot] could not draw:", e); setSnapshotMode(false); }
      });
    }
  }
  // Saved once the load has settled, when the tab is idle: putting ~15MB in IndexedDB
  // structured-clones it on the main thread.
  let _snapSaveTimer = null;
  function scheduleSnapshotSave(payload) {
    if (_inFrame) return;
    const userId = payload.userId || localStorage.getItem("moduli-userId");
    if (!userId || !payload.gridId) return;
    // A SHALLOW COPY NOW: the deferred catalogue is concatenated onto this same payload
    // object (pendingFullState.occurrences = …concat(rest)) before the save runs, which made
    // the snapshot 26k rows / 36MB instead of the ~8k on-screen half.
    const core = { ...payload };
    clearTimeout(_snapSaveTimer);
    _snapSaveTimer = setTimeout(() => {
      const run = () => { if (!unbound) saveBootSnapshot(userId, core); };
      if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 10000 });
      else run();
    }, 20000);
  }

  socket.on("full_state", onFullState);
  // Ack each chunk ON ARRIVAL, before handling it: the server keeps only two in flight (server emitDeferred, paced so
  // the heartbeat never waits behind the whole catalogue on a slow link).
  const onFullStateRestAcked = (rest, ack) => { try { ack?.(); } catch { /* an old server sends no ack */ } onFullStateRest(rest); };
  socket.on("full_state_rest", onFullStateRestAcked);

  // Priority state — renders the visible grid immediately with the viewport slice.
  // No operations fired here; full_state (arriving right after) handles that.
  function onPriorityState(payload = {}) {
    if (payload.gridId) localStorage.setItem("moduli-gridId", payload.gridId);
    // Seed localOccsById so any interim fireOperations calls see the viewport data
    for (const o of payload.occurrences || []) {
      const id = o.id || o._id?.toString?.();
      if (id) setLocalOcc(id, { ...o, id });
    }
    socketDispatch({ type: ActionTypes.PRIORITY_STATE, payload });
    // Operations intentionally skipped — full_state fires them with the complete dataset
  }
  socket.on("priority_state", onPriorityState);

  // Lazy textmap loading — server responds to request_textmap with textmaps_loaded
  function onTextmapsLoaded(updates = []) {
    for (const { id, textmap } of updates) {
      if (!id || !textmap) continue;
      if (localOccsById[id]) setLocalOcc(id, { ...localOccsById[id], textmap });
      socketDispatch({ type: ActionTypes.UPDATE_OCCURRENCE, payload: { occurrence: { id, textmap } } });
    }
  }
  socket.on("textmaps_loaded", onTextmapsLoaded);

  // Undo/redo, SLOW PATH: the server could not express the restore as a keyed
  // patch (a grid snapshot, an unknown model) and asks for a full re-hydrate.
  // Mark a force-sync pending so mounted editors accept the reverted content
  // when it lands; without it their echo guards (focus / recently-typed) reject
  // an undo outright and the revert never reaches the screen.
  const onSyncState = () => {
    requestForceSync();
    socket.emit("request_full_state");
  };
  socket.on("sync_state", onSyncState);

  // Undo/redo, FAST PATH — the documents that actually changed.
  //
  // This used to BE `sync_state` for every undo, and undoing one checkbox took
  // ~26 seconds to settle: a 21,039-occurrence cache reload, a full_state
  // re-hydrate, and then the onLoad op sweep it provokes writing ~30
  // occurrences back, each minting a transaction and echoing.
  //
  // ── IT DELIBERATELY FIRES NO OPERATIONS ──────────────────────────────────
  // `onOccurrenceUpdated` fires a MeasureOp on any field change, which is right
  // for someone else's edit and WRONG here: a write and its whole operation
  // cascade are one action, so the snapshots being restored already contain
  // everything those operations derived. Re-running them recomputes what the
  // undo just reverted, and their writes mint new transactions the user never
  // made. So this applies to the store directly rather than reusing the CRUD
  // handlers.
  const UNDO_DISPATCH = {
    occurrence: (doc) => ({ type: ActionTypes.UPDATE_OCCURRENCE, payload: { occurrence: doc } }),
    field:      (doc) => ({ type: ActionTypes.UPDATE_FIELD,      payload: { field: doc } }),
    view:       (doc) => ({ type: ActionTypes.UPDATE_VIEW,       payload: { view: doc } }),
    folder:     (doc) => ({ type: ActionTypes.UPDATE_FOLDER,     payload: { folder: doc } }),
    manifest:   (doc) => ({ type: ActionTypes.UPDATE_MANIFEST,   payload: { manifest: doc } }),
    operation:  (doc) => ({ type: ActionTypes.UPDATE_OPERATION,  payload: { operation: doc } }),
  };
  const UNDO_DELETE = {
    occurrence: (id) => ({ type: ActionTypes.DELETE_OCCURRENCE, payload: { occurrenceId: id } }),
    field:      (id) => ({ type: ActionTypes.DELETE_FIELD,      payload: { fieldId: id } }),
    view:       (id) => ({ type: ActionTypes.DELETE_VIEW,       payload: { viewId: id } }),
    folder:     (id) => ({ type: ActionTypes.DELETE_FOLDER,     payload: { folderId: id } }),
    manifest:   (id) => ({ type: ActionTypes.DELETE_MANIFEST,   payload: { manifestId: id } }),
    operation:  (id) => ({ type: ActionTypes.DELETE_OPERATION,  payload: { operationId: id } }),
  };
  const onUndoApplied = ({ docs } = {}) => {
    // No list means the server could not describe the restore. Fall back to the
    // slow path rather than silently applying nothing — an undo that does not
    // reach the screen reads as an undo that did not happen.
    if (!Array.isArray(docs) || docs.length === 0) { onSyncState(); return; }
    requestForceSync();
    for (const { model, id, doc } of docs) {
      if (!id) continue;
      if (doc == null) {
        if (model === "module") { socketDispatch(deleteModuleAction(id)); continue; }
        const del = UNDO_DELETE[model];
        if (del) socketDispatch(del(id));
        if (model === "occurrence") dropLocalOcc(id);
        continue;
      }
      if (model === "module") { socketDispatch(updateModuleAction(doc)); continue; }
      const make = UNDO_DISPATCH[model];
      if (!make) continue;
      // Keep the local overlay current before React re-renders from it — the
      // same order `onOccurrenceUpdated` uses.
      if (model === "occurrence") setLocalOcc(id, doc);
      socketDispatch(make(doc));
    }
    // The restored rows are in the store now: release the force so open editors
    // take them past their focus/typed guards. Only the full_state path ever
    // committed it, so an undo on THIS path never reached an open editor.
    commitForceSync();
    scheduleFeedSync();
  };
  socket.on("undo_applied", onUndoApplied);

  // ======================================================
  // MODULES (unified CRUD — replaces container/instance/panel handlers)
  // ======================================================
  function onModuleCreated({ module: mod } = {}) {
    if (!mod?.id) return;
    socketDispatch(createModuleAction(mod));
  }

  function onModuleUpdated({ module: mod } = {}) {
    if (!mod?.id) return;
    socketDispatch(updateModuleAction(mod));

    // Fire onModuleUpdate trigger
    fireOperations("ModuleOp", {
      type: "ModuleOp",
      moduleId: mod.id,
      moduleRole: mod.role,
      label: mod.label,
      kind: mod.kind,
    });
  }

  function onModuleDeleted({ moduleId } = {}) {
    if (!moduleId) return;
    socketDispatch(deleteModuleAction(moduleId));
  }

  socket.on("module_created", onModuleCreated);
  socket.on("module_updated", onModuleUpdated);
  socket.on("module_deleted", onModuleDeleted);

  // ======================================================
  // OCCURRENCES (CRUD)
  // ======================================================
  // Burst detector for bulk occurrence_created floods (Wikipedia/markdown imports,
  // cross-window mass creates). The server echoes one event per minted entity; a
  // big import is 200+. The per-entity trigger path below rebuilds the whole
  // occurrence map + reverse map (O(N)) AND runs every operation, so the flood is
  // O(N²) of SYNCHRONOUS work → the main thread blocks for the entire import (the
  // UI + the assistant progress timer visibly freeze). A bulk echo is not user
  // automation, so once we're clearly in a burst we skip the per-entity trigger.
  let _createBurstCount = 0;
  let _createBurstResetTimer = null;
  const CREATE_BURST_THRESHOLD = 12;  // > this many creates within the window → bulk
  const CREATE_BURST_WINDOW_MS = 300;
  function _noteCreateBurst() {
    _createBurstCount++;
    if (_createBurstResetTimer) clearTimeout(_createBurstResetTimer);
    _createBurstResetTimer = setTimeout(() => { _createBurstCount = 0; _createBurstResetTimer = null; }, CREATE_BURST_WINDOW_MS);
  }
  function _inCreateBurst() { return _createBurstCount > CREATE_BURST_THRESHOLD; }

  function onOccurrenceCreated({ occurrence } = {}) {
    if (echoFeedScope(occurrence, null, stateRef.current?.gridId || stateRef.current?.grid?._id || null) !== "none") scheduleFeedSync();
    if (!occurrence?.id) return;

    // Keep local cache current before React re-renders stateRef
    setLocalOcc(occurrence.id, occurrence);

    socketDispatch({
      type: ActionTypes.CREATE_OCCURRENCE,
      payload: { occurrence },
    });

    // Fire onCreate trigger with context from the new occurrence.
    // Skip the fire when (a) THIS client already fired it optimistically /
    // op-emitted it (server own-echo — without this guard an op-created occurrence
    // re-fires OccurrenceCreateOp at depth 0 → unbounded async create loop), OR
    // (b) we're in a BULK BURST (import / mass create — see _noteCreateBurst). The
    // O(N) label resolution below runs ONLY inside the fire branch now, so echoes
    // AND bursts pay nothing — that's what un-freezes the import.
    _noteCreateBurst();
    // A FEED COPY is derived data: the tab that minted it creates it with
    // `fireTrigger: false` (helpers/feedSync), and trackers exclude feed copies
    // by rule. Another tab's mint reaches here as an echo this tab never marked,
    // so without this check every OTHER open tab ran the whole OccurrenceCreateOp
    // sweep per copy — 11 x ~145ms after one toolbar date step (prod, 2026-09-19).
    const isFeedCopy = !!occurrence.meta?.feedSourceId;
    if (!isFeedCopy && !optimisticFiredSet.has(occurrence.id) && !opEmittedOccIds.has(occurrence.id) && !_inCreateBurst()) {
      // Resolve container + panel labels so operations can use $trigger.containerLabel / panelLabel
      const _stateNow = stateRef.current || {};
      const _occById = { ...Object.fromEntries((_stateNow.occurrences||[]).map(o=>[o.id,o])), ...localOccsById };
      const _modsArr = _stateNow.modules || [];
      const _containerOcc = occurrence.parentId ? _occById[occurrence.parentId] : null;
      const _containerMod = _containerOcc ? _modsArr.find(m => m.id === _containerOcc.moduleId) : null;
      const _revMap = buildReverseMap(Object.values(_occById));
      const _gridOccSet = new Set(_stateNow.grid?.occurrences || []);
      const _panelOcc = findGridPanelOcc(_containerOcc, _revMap, _occById, _gridOccSet);
      const _panelMod = _panelOcc ? _modsArr.find(m => m.id === _panelOcc.moduleId) : null;
      const ancestors = operationsBridge.getAncestorChain?.(occurrence.id) || { ids: [], labels: [] };
      fireOperations("OccurrenceCreateOp", {
        type: "OccurrenceCreateOp",
        occurrenceId: occurrence.id,
        instanceId: occurrence.moduleId,
        containerId: occurrence.parentId,
        panelId: _panelOcc?.moduleId || occurrence.panelId,
        containerLabel: _containerMod?.label || "",
        panelLabel: _panelMod?.label || "",
        fields: occurrence.fields || {},
        _ancestorIds: ancestors.ids,
        _ancestorLabels: ancestors.labels,
      });
    }
    optimisticFiredSet.delete(occurrence.id);
    opEmittedOccIds.delete(occurrence.id);
  }

  function onOccurrenceUpdated({ occurrence: incoming, derived = false } = {}) {
    if (!incoming?.id) { scheduleFeedSync(); return; }
    scheduleFeedSyncForEcho(incoming, localOccsById[incoming.id]);
    // Another window's PANEL layout (its pages, place, visibility) stays in that window (helpers/windowLayout).
    const occurrence = incomingPanelUpdate(incoming, currentPanelIds(), { phoneShared: phoneSharesRowsCols(stateRef.current?.grid) });

    const prevOcc = localOccsById[occurrence.id];

    // Keep local cache current before React re-renders stateRef. A panel update with its layout stripped is a
    // PARTIAL row: the overlay replaces whole rows, so it keeps the panel's own pages from before.
    setLocalOcc(occurrence.id, occurrence !== incoming && prevOcc ? { ...prevOcc, ...occurrence } : occurrence);

    socketDispatch({
      type: ActionTypes.UPDATE_OCCURRENCE,
      payload: { occurrence },
    });

    // Fire operations on field change — skip if already fired optimistically by CommitHelpers, and skip an
    // operation's write from another tab (`derived`, set by the server): that tab already ran every operation it
    // triggers. Running them here too rebuilt the whole-grid parent index and occurrence map per echo and repeated
    // the writes — ~290 echoes for one first-of-day build (2026-12-15). Several tabs now behave like one.
    if (derived) { optimisticFiredSet.delete(occurrence.id); return; }
    // Coalesces all changed fields into ONE compound MeasureOp; matchSubjectFilter
    // matches on `transaction.fields[targetId]` so per-field-targeted triggers still match.
    if (!optimisticFiredSet.has(occurrence.id)) {
      const prevFields = prevOcc?.fields || {};
      const changedFields = {};
      for (const fid of Object.keys(occurrence.fields || {})) {
        if (JSON.stringify(occurrence.fields[fid]) !== JSON.stringify(prevFields[fid])) {
          changedFields[fid] = occurrence.fields[fid];
        }
      }
      if (Object.keys(changedFields).length > 0) {
        const ancestors = operationsBridge.getAncestorChain?.(occurrence.id) || { ids: [], labels: [] };
        fireOperations("MeasureOp", {
          type: "MeasureOp",
          occurrenceId: occurrence.id,
          instanceId: occurrence.moduleId,
          fields: changedFields,
          _ancestorIds: ancestors.ids,
          _ancestorLabels: ancestors.labels,
        });
      }
    }
    // Clear the optimistic flag either way (server echo received)
    optimisticFiredSet.delete(occurrence.id);
  }

  function onOccurrenceDeleted(payload = {}) {
    scheduleFeedSync();
    const occurrenceId = payload.occurrenceId || payload.id;
    if (!occurrenceId) return;

    // Save field data BEFORE removing from cache (needed for MeasureOp below)
    const removedOcc = localOccsById[occurrenceId];

    // Remove from local cache immediately
    dropLocalOcc(occurrenceId);

    socketDispatch({
      type: ActionTypes.DELETE_OCCURRENCE,
      payload: { occurrenceId },
    });
    // Deleted elsewhere (another tab, or the server refusing a duplicate): take
    // its embed out of any editor here too, or that editor re-saves the dead
    // node (helpers/embedRegistry.dropEmbedsOf).
    dropEmbedsOf(occurrenceId);

    // Skip if THIS client already fired the delete trigger optimistically
    // (CommitHelpers.deleteOccurrence). Otherwise the server's own-echo of an
    // op-deleted occurrence re-fires OccurrenceDeleteOp at depth 0 (outside the
    // synchronous self-trigger guard) → rebuild op re-deletes → emits → echoes →
    // unbounded async loop (the OccurrenceDeleteOp depth-cap flood).
    // A FEED COPY's delete is derived data, the twin of onOccurrenceCreated's
    // rule: the syncing tab sweeps with `fireTrigger: false`, so the echo must
    // not run the OccurrenceDeleteOp sweep in every other tab (~11 x 140ms per
    // toolbar date step on prod, 2026-09-19).
    const isFeedCopy = !!removedOcc?.meta?.feedSourceId;
    if (!isFeedCopy && !optimisticFiredSet.has(occurrenceId) && !opEmittedOccIds.has(occurrenceId)) {
      // Compute the ancestor chain for the just-deleted occurrence using the
      // override (the occurrence is gone from localOccsById, so the live-overlay
      // walk inside getAncestorChain would miss it; we walk from the snapshot).
      let delAncestors = { ids: [], labels: [] };
      if (removedOcc) {
        // Best-effort: use bridge if it still resolves; otherwise just walk
        // parentId from the snapshot.
        const probe = operationsBridge.getAncestorChain?.(occurrenceId);
        if (probe && (probe.ids.length || probe.labels.length)) delAncestors = probe;
      }
      // ONE trigger per user action — OccurrenceDeleteOp carries the deleted
      // occurrence's fields so field-scoped onDelete triggers
      // (subjectType:"field" → transaction.fields[targetId]) match. No piggyback
      // MeasureOp — onChange is reserved for value edits on a live occurrence.
      fireOperations("OccurrenceDeleteOp", {
        type: "OccurrenceDeleteOp",
        occurrenceId,
        instanceId: payload.instanceId || removedOcc?.moduleId,
        containerId: payload.containerId || removedOcc?.parentId,
        fields: removedOcc?.fields || {},
        _ancestorIds: delAncestors.ids,
        _ancestorLabels: delAncestors.labels,
        // Trigger-context snapshot — see CommitHelpers.deleteOccurrence.
        _occurrenceSnapshot: removedOcc || null,
      });
    }
    optimisticFiredSet.delete(occurrenceId);
    opEmittedOccIds.delete(occurrenceId);
  }

  socket.on("occurrence_created", onOccurrenceCreated);
  socket.on("occurrence_updated", onOccurrenceUpdated);
  socket.on("occurrence_deleted", onOccurrenceDeleted);
  // A cross-grid MOVE (socketHandlers/crossGrid): the other grid has its copy; the window the drag started in deletes
  // the original through the ordinary delete (from where it sat, so a file homed in Files only leaves that spot).
  function onCrossGridMoved({ sourceOccurrenceId, sourceWindowId } = {}) {
    if (!sourceOccurrenceId || sourceWindowId !== getWindowId()) return;
    const occurrence = localOccsById[sourceOccurrenceId] || (stateRef.current?.occurrences || []).find((o) => o.id === sourceOccurrenceId);
    if (!occurrence) return;
    deleteOccurrence({ dispatch: socketDispatch, socket, occurrenceId: sourceOccurrenceId, occurrence, fromParentId: occurrence.parentId || null });
  }
  socket.on("cross_grid_moved", onCrossGridMoved);

  // Stale-write rejection (#26 cheapest-level conflict resolution).
  // Server emits this when an update_occurrence's expectedUpdatedAt is
  // older than the stored copy — another window beat us. We sync the
  // server's current state into local + Redux + toast the user so they
  // know their edit was lost.
  function onOccurrenceStale({ occurrence, reason } = {}) {
    if (!occurrence?.id) return;
    setLocalOcc(occurrence.id, occurrence);
    socketDispatch({ type: ActionTypes.UPDATE_OCCURRENCE, payload: { occurrence } });
    // A refused TEXT save: the open editor still shows the old text, and its
    // guards would keep it there — make it show what the server has.
    if (reason === "textmap") requestEditorAdopt(occurrence.id);
    try {
      toast?.(reason === "textmap"
        ? "This text changed elsewhere — showing the newer version."
        : "Refreshed — another window had a newer edit.", { duration: 3500 });
    } catch {}
  }
  socket.on("occurrence_stale", onOccurrenceStale);

  // Persistence ack from the server — sent ONLY to the originator after a
  // successful update_occurrence. Carries just the fresh updatedAt (and
  // fieldUpdatedAt map when fields were written). Patches the local cache
  // so the NEXT write on this occurrence sends a current expectedUpdatedAt
  // and doesn't trip the stale-write guard. Without this ack the
  // originator's updatedAt stays frozen at the value from full_state and
  // every subsequent write looks stale → spurious "another window had a
  // newer edit" toast despite no other window existing.
  function onOccurrencePersisted({ id, updatedAt, fieldUpdatedAt } = {}) {
    if (!id || !updatedAt) return;
    const prev = localOccsById[id];
    if (!prev) return;
    const patch = { ...prev, updatedAt };
    if (fieldUpdatedAt && typeof fieldUpdatedAt === "object") patch.fieldUpdatedAt = fieldUpdatedAt;
    setLocalOcc(id, patch);
    // Skip Redux dispatch — these timestamps are stale-check bookkeeping;
    // no UI consumes them, so we avoid the re-render storm of N persists
    // per pipeline run.
  }
  socket.on("occurrence_persisted", onOccurrencePersisted);

  // Per-field conflict (#26 medium-tier conflict resolution). Server
  // emits this when a fields-patch carried `expectedFieldUpdatedAt`
  // baselines and at least one field's stored timestamp is newer
  // than the client's expectation. Non-conflicting fields in the same
  // patch were auto-merged and broadcast via the regular
  // `occurrence_updated` path; this event covers ONLY the rejected
  // fields so the client can surface a "same field touched in another
  // window" decision to the user. Default UX: sync the server's value
  // for the conflicting field + toast with the count.
  function onOccurrenceFieldConflict({ occurrenceId, conflicts, occurrence } = {}) {
    if (!occurrenceId || !conflicts) return;
    // Refresh local cache + Redux to the server's current state so the
    // user sees the winning value immediately. The user's attempt for
    // the conflicting field is dropped — same trade as the cheap tier,
    // but only for the colliding field instead of the whole occurrence.
    if (occurrence?.id) {
      setLocalOcc(occurrence.id, occurrence);
      socketDispatch({ type: ActionTypes.UPDATE_OCCURRENCE, payload: { occurrence } });
    }
    const count = Object.keys(conflicts).length;
    try {
      toast?.(
        count === 1
          ? "1 field had a newer edit in another window — yours was discarded for that field."
          : `${count} fields had newer edits in other windows — your values were discarded for those.`,
        { duration: 4000 }
      );
    } catch {}
  }
  socket.on("occurrence_field_conflict", onOccurrenceFieldConflict);

  // ======================================================
  // FIELDS (CRUD)
  // ======================================================
  function onFieldCreated({ field } = {}) {
    if (!field?.id) return;

    socketDispatch({
      type: ActionTypes.CREATE_FIELD,
      payload: { field },
    });
  }

  function onFieldUpdated({ field } = {}) {
    if (!field?.id) return;

    socketDispatch({
      type: ActionTypes.UPDATE_FIELD,
      payload: { field },
    });
  }

  function onFieldDeleted(payload = {}) {
    const fieldId = payload.fieldId || payload.id;
    if (!fieldId) return;

    socketDispatch({
      type: ActionTypes.DELETE_FIELD,
      payload: { fieldId },
    });
  }

  socket.on("field_created", onFieldCreated);
  socket.on("field_updated", onFieldUpdated);
  socket.on("field_deleted", onFieldDeleted);

  // panel_created/updated/deleted are now handled via module_created/updated/deleted

  // ======================================================
  // GRIDS (CRUD)
  // ======================================================
  function onGridUpdated(payload = {}) {
    // The REST route (routes/apiV1) sends `{ grid }` with the id INSIDE it.
    const gridId = payload.gridId || payload.id || payload.grid?.id;
    // Every window keeps its own layout and date (helpers/windowLayout): another WINDOW's (it names its socket) is not
    // taken here. A change from no window (the API, Jonah) still is — unless the server says it changed no layout
    // (`keepLayout`: the VR routes write one meta key and send the whole meta back; taking it whole put the server's
    // stale layoutTree over this window's own whenever the headset saved its room — user, 2026-11-03).
    const raw = payload.grid || payload;
    const patch = (payload.originSocketId || payload.keepLayout)
      ? incomingGridPatch(raw, stateRef.current?.grid?.meta, { keepGridKeys: phoneSharesRowsCols(stateRef.current?.grid) ? PHONE_SHARED_GRID_KEYS : [] })
      : raw;

    if (!gridId) return;

    socketDispatch({
      type: ActionTypes.UPDATE_GRID,
      payload: { gridId, grid: patch },
    });

    // Fire NavigationOp operations when active filter values change (date navigation)
    if (patch.activeFilterValues !== undefined) {
      // Extract a representative date from the new filter values for $trigger.date
      const filterDate = Object.values(patch.activeFilterValues || {}).find(v => {
        if (!v || typeof v !== "string") return false;
        const d = new Date(v);
        return !isNaN(d);
      });
      // ONE tab runs the date-change ops. A change made in another tab was run
      // THERE (its builds reach us as echoes); running them again here rebuilt
      // the same columns in every open tab, the server refused the duplicates,
      // and each tab then swept the other's rows — ~5.7s of echo handling per
      // toolbar step with two tabs open (prod, 2026-09-19). A page's own date
      // change already works this way (updateOccurrenceFilterOverride fires
      // locally only). A change with no origin tab (the REST API) is run by
      // the sync leader, so exactly one tab still builds for it.
      if (!payload.originSocketId && (_isSyncLeader || !socket?.connected)) {
        fireOperations("NavigationOp", { type: "NavigationOp", activeFilterValues: patch.activeFilterValues, date: filterDate || null });
      }
      scheduleFeedSync();
    }
  }

  // ✅ UPDATED: self-heal other windows when their active grid is deleted
  function onGridDeleted(payload = {}) {
    const gridId = payload.gridId || payload.id;
    if (!gridId) return;

    socketDispatch({
      type: ActionTypes.DELETE_GRID,
      payload: { gridId },
    });

    const saved = localStorage.getItem("moduli-gridId");
    if (saved && saved === gridId) {
      localStorage.removeItem("moduli-gridId");
      // ✅ in no-echo mode, other windows must re-hydrate themselves
      socket.emit("request_full_state");
    }
  }

  function onGridCreated(payload = {}) {
    const grid = payload.grid || payload;
    socketDispatch({
      type: ActionTypes.CREATE_GRID,
      payload: { grid },
    });
  }

  socket.on("grid_updated", onGridUpdated);
  socket.on("grid_deleted", onGridDeleted);
  socket.on("grid_created", onGridCreated);

  // ======================================================
  // FOLDERS / VIEWS / MANIFESTS / OPERATIONS (CRUD)
  //
  // These broadcasts come from the /api/v1 REST endpoints (used by the
  // assistant + external API). full_state already seeds the maps; these
  // listeners keep them live so assistant-driven folder/view/manifest/
  // operation changes repaint without a manual refresh. Reducer cases +
  // action creators already exist — we just route the events here.
  // ======================================================
  function onFolderCreated(p = {}) { const folder = p.folder || p; if (folder?.id) socketDispatch({ type: ActionTypes.CREATE_FOLDER, payload: { folder } }); }
  function onFolderUpdated(p = {}) { const folder = p.folder || p; if (folder?.id) socketDispatch({ type: ActionTypes.UPDATE_FOLDER, payload: { folder } }); }
  function onFolderDeleted(p = {}) { const folderId = p.folderId || p.id; if (folderId) socketDispatch({ type: ActionTypes.DELETE_FOLDER, payload: { folderId } }); }

  function onViewCreated(p = {}) { const view = p.view || p; if (view?.id) socketDispatch({ type: ActionTypes.CREATE_VIEW, payload: { view } }); }
  function onViewUpdated(p = {}) {
    const view = p.view || p;
    if (!view?.id) return;
    // Which page a panel shows is layout: a local-layout tab keeps its own.
    if (isLocalLayout()) return;
    if (view.activeOccurrenceId) recordViewPage(localStorage.getItem("moduli-gridId"), view.id, view.activeOccurrenceId);
    socketDispatch({ type: ActionTypes.UPDATE_VIEW, payload: { view } });
  }
  function onViewDeleted(p = {}) { const viewId = p.viewId || p.id; if (viewId) socketDispatch({ type: ActionTypes.DELETE_VIEW, payload: { viewId } }); }

  function onManifestCreated(p = {}) { const manifest = p.manifest || p; if (manifest?.id) socketDispatch({ type: ActionTypes.CREATE_MANIFEST, payload: { manifest } }); }
  function onManifestUpdated(p = {}) { const manifest = p.manifest || p; if (manifest?.id) socketDispatch({ type: ActionTypes.UPDATE_MANIFEST, payload: { manifest } }); }
  function onManifestDeleted(p = {}) { const manifestId = p.manifestId || p.id; if (manifestId) socketDispatch({ type: ActionTypes.DELETE_MANIFEST, payload: { manifestId } }); }

  function onOperationCreated(p = {}) { const operation = p.operation || p; if (operation?.id) socketDispatch({ type: ActionTypes.CREATE_OPERATION, payload: { operation } }); }
  function onOperationUpdated(p = {}) { const operation = p.operation || p; if (operation?.id) socketDispatch({ type: ActionTypes.UPDATE_OPERATION, payload: { operation } }); }
  function onOperationDeleted(p = {}) { const operationId = p.operationId || p.id; if (operationId) socketDispatch({ type: ActionTypes.DELETE_OPERATION, payload: { operationId } }); }

  socket.on("folder_created", onFolderCreated);
  socket.on("folder_updated", onFolderUpdated);
  socket.on("folder_deleted", onFolderDeleted);
  socket.on("view_created", onViewCreated);
  socket.on("view_updated", onViewUpdated);
  socket.on("view_deleted", onViewDeleted);
  socket.on("manifest_created", onManifestCreated);
  socket.on("manifest_updated", onManifestUpdated);
  socket.on("manifest_deleted", onManifestDeleted);
  socket.on("operation_created", onOperationCreated);
  socket.on("operation_updated", onOperationUpdated);
  socket.on("operation_deleted", onOperationDeleted);

  // ======================================================
  // AUTH
  // ======================================================
  function onAuthSuccess({ token, userId } = {}) {
    console.log("[socket] auth_success", { userId });

    persistAuth({ token, userId });

    socketDispatch({
      type: ActionTypes.SET_USER_ID,
      payload: { userId },
    });

    try {
      socket.disconnect();
    } catch {}

    socket.auth = { token };
    socket.connect();

    socket.once("connect", () => {
      const savedGridId = localStorage.getItem("moduli-gridId");
      socket.emit(
        "request_full_state",
        savedGridId ? { gridId: savedGridId } : undefined
      );
    });
  }

  function onAuthError(msg) {
    console.log("[socket] auth_error:", msg);
    clearAuth();
    socketDispatch({ type: ActionTypes.LOGOUT });
  }

  function onConnectError(err) {
    const msg = err?.message;
    console.log("[socket] connect_error:", msg);

    if (msg === "INVALID_TOKEN" || msg === "USER_NOT_FOUND") {
      clearAuth();

      socketDispatch({ type: ActionTypes.LOGOUT });

      try {
        socket.disconnect();
      } catch {}

      socket.auth = {};
      socket.connect();
    }
  }

  socket.on("auth_success", onAuthSuccess);
  socket.on("auth_error", onAuthError);
  socket.on("connect_error", onConnectError);

  // ======================================================
  // GENERIC CRUD — Manifests, Views, Folders, Operations
  // ======================================================
  const genericModels = [
    { name: "manifest", createType: ActionTypes.CREATE_MANIFEST, updateType: ActionTypes.UPDATE_MANIFEST, deleteType: ActionTypes.DELETE_MANIFEST },
    { name: "view", createType: ActionTypes.CREATE_VIEW, updateType: ActionTypes.UPDATE_VIEW, deleteType: ActionTypes.DELETE_VIEW },
    { name: "folder", createType: ActionTypes.CREATE_FOLDER, updateType: ActionTypes.UPDATE_FOLDER, deleteType: ActionTypes.DELETE_FOLDER },
    { name: "operation", createType: ActionTypes.CREATE_OPERATION, updateType: ActionTypes.UPDATE_OPERATION, deleteType: ActionTypes.DELETE_OPERATION },
  ];

  const genericHandlers = [];

  for (const { name, createType, updateType, deleteType } of genericModels) {
    const onCreated = (payload = {}) => {
      const entity = payload[name];
      if (!entity?.id) return;
      socketDispatch({ type: createType, payload: { [name]: entity } });
    };
    const onUpdated = (payload = {}) => {
      const entity = payload[name];
      if (!entity?.id) return;
      socketDispatch({ type: updateType, payload: { [name]: entity } });
    };
    const onDeleted = (payload = {}) => {
      const entityId = payload[`${name}Id`] || payload.id;
      if (!entityId) return;
      socketDispatch({ type: deleteType, payload: { [`${name}Id`]: entityId } });
    };

    socket.on(`${name}_created`, onCreated);
    socket.on(`${name}_updated`, onUpdated);
    socket.on(`${name}_deleted`, onDeleted);

    genericHandlers.push({ name, onCreated, onUpdated, onDeleted });
  }

  // ======================================================
  // OPERATION EXECUTOR — fires on transactions + full_state load
  // ======================================================

  /**
   * Apply a single operation effect: optimistic dispatch + socket emit.
   * Effects are returned by executePipeline for real CRUD operations
   * (not just display-value updates).
   */
  function applyOperationEffect(effect, state) {
    if (!effect?._effect) return;

    switch (effect._effect) {
      // ======================================================
      // Unified UPDATE-verb effects (routed by applyUpdate.js)
      // ======================================================

      case "UPDATE_ITEM_FIELD": {
        // subKind: "value" (fires MeasureOp → onChange triggers) or "flow" (no trigger)
        // Overlays localOccsById on the frozen pass-state so writes can find items
        // that were CREATEd earlier in the same pipeline tick.
        const occOverlay = mergedOccsOverlay(state.occurrencesById);

        // Auto-attach the field to the target module's fieldBindings if missing.
        // Module-level bindings are the canonical contract the rest of the
        // system reads (every renderer, form, picker walks `module.fieldBindings`).
        // When a value lands on an occurrence whose module doesn't bind that
        // field, the field pill never appears even though occ.fields[fieldId]
        // is set. Adding the binding to the module surfaces the pill on every
        // occurrence sharing the module — by design: occurrences without a
        // value just render an empty pill, which is the coherent system
        // behavior. Idempotent — already-bound fields are skipped.
        if (effect.subKind !== "flow" && effect.fieldId) {
          const occ = occOverlay[effect.itemId];
          const mod = occ ? state.modulesById?.[occ.moduleId] : null;
          if (mod) {
            const bindings = mod.fieldBindings || [];
            const alreadyBound = bindings.some(b => b?.fieldId === effect.fieldId);
            if (!alreadyBound) {
              const nextBindings = [
                ...bindings,
                { fieldId: effect.fieldId, role: "input", order: bindings.length },
              ];
              updateModule({
                dispatch: socketDispatch, socket,
                module: { id: mod.id, fieldBindings: nextBindings },
                emit: true,
              });
            }
          }
        }

        if (effect.subKind === "flow") {
          const occ = occOverlay[effect.itemId];
          if (!occ) break;
          const existing = occ.fields?.[effect.fieldId];
          const fields = {
            ...occ.fields,
            [effect.fieldId]: {
              value: existing?.value !== undefined ? existing.value : existing,
              flow: effect.value,
            },
          };
          updateOccurrence({ dispatch: socketDispatch, socket, occurrence: { id: effect.itemId, fields } });
        } else {
          // No-op guard: skip if the new value is identical to what's
          // already stored. Without this, a tracker that re-computes the
          // same sum on every fire (e.g. Total Subscriptions writing
          // amount=30.97 every time) re-emits MeasureOp and can cascade
          // into the recursion cap. Equality via JSON to handle arrays/
          // objects + primitives uniformly.
          const _curOcc = occOverlay[effect.itemId];
          const _curVal = _curOcc?.fields?.[effect.fieldId]?.value;
          const _isSame = (() => {
            if (_curVal === effect.value) return true;
            if (_curVal == null && effect.value == null) return true;
            try { return JSON.stringify(_curVal) === JSON.stringify(effect.value); }
            catch (_) { return false; }
          })();
          // Opt-in: `window.__fieldDiag = true` logs every op field write and
          // whether the no-op guard let it through (off by default).
          if (typeof window !== "undefined" && window.__fieldDiag) {
            console.log("[field-diag]", effect._sourceOpId, effect.itemId, effect.fieldId, "cur=", JSON.stringify(_curVal), "new=", JSON.stringify(effect.value), _isSame ? "SKIP" : "WRITE");
          }
          if (!_isSame) {
            setOccurrenceFieldValue({
              dispatch: socketDispatch,
              socket,
              occurrencesById: occOverlay,
              occurrences: state.occurrences,
              occurrenceId: effect.itemId,
              fieldId: effect.fieldId,
              value: effect.value,
              flow: "replace",
            });
          }
        }
        break;
      }

      // A MOVE is a reparent. `MOVE_OCCURRENCE` — the only move action the editor
      // offers — used to emit a `move_occurrence` socket event that NO server
      // handler has ever listened for, so in a tab the step ran, reported
      // `MOVE_OCCURRENCE=1` and moved nothing (found building "Schedule: Route
      // by Timeslot" by clicking, 2026-10-02; five live poms ops use it). Both
      // effects go through the one reparent below.
      case "MOVE_OCCURRENCE":
      case "UPDATE_ITEM_PARENT": {
        const itemId = effect._effect === "MOVE_OCCURRENCE" ? effect.occurrenceId : effect.itemId;
        const toParentId = effect._effect === "MOVE_OCCURRENCE" ? effect.toContainerId : effect.toParentId;
        if (!itemId || !toParentId || itemId === toParentId) break;
        const occOverlay = mergedOccsOverlay(state.occurrencesById);
        const occ = occOverlay[itemId];
        if (!occ) break;
        const fromParentId = occ.parentId;

        if (fromParentId && fromParentId !== toParentId) {
          const fromParent = occOverlay[fromParentId];
          if (fromParent) {
            updateOccurrence({ dispatch: socketDispatch, socket, occurrence: {
              id: fromParentId,
              occurrences: (fromParent.occurrences || []).filter(x => x !== itemId),
            }});
          }
        }

        updateOccurrence({ dispatch: socketDispatch, socket, occurrence: {
          id: itemId,
          parentId: toParentId,
        }});

        const toParent = occOverlay[toParentId];
        if (toParent && !(toParent.occurrences || []).includes(itemId)) {
          updateOccurrence({ dispatch: socketDispatch, socket, occurrence: {
            id: toParentId,
            occurrences: [...(toParent.occurrences || []), itemId],
          }});
        }
        break;
      }

      case "UPDATE_ITEM_META": {
        const occOverlay = mergedOccsOverlay(state.occurrencesById);
        const occ = occOverlay[effect.itemId];
        if (!occ) break;
        // Two emit shapes:
        //   - metaPath: [seg, seg, ...] + value — deep-set at the nested path,
        //     clone-merging at each level so siblings under the same parent are
        //     preserved (writing meta.table.cells["0:0"] keeps meta.table.columns,
        //     meta.table.rowCount, and all other cells intact).
        //   - metaPatch: { key: value } — legacy shallow merge (kept for any
        //     direct emitters; applyUpdate now emits metaPath instead).
        let nextMeta;
        if (Array.isArray(effect.metaPath) && effect.metaPath.length) {
          const path = effect.metaPath;
          nextMeta = { ...(occ.meta || {}) };
          let cursor = nextMeta;
          for (let i = 0; i < path.length - 1; i++) {
            const key = path[i];
            const existing = cursor[key];
            cursor[key] = existing && typeof existing === "object" && !Array.isArray(existing)
              ? { ...existing }
              : {};
            cursor = cursor[key];
          }
          cursor[path[path.length - 1]] = effect.value;
        } else {
          nextMeta = { ...(occ.meta || {}), ...(effect.metaPatch || {}) };
        }
        // Mirror the freshly-computed meta into the local overlay BEFORE
        // emitting. Without this, a subsequent UPDATE_ITEM_META in the same
        // effect batch (e.g. the Schedule Table op writing 4 cells per row)
        // reads the pre-write meta from localOccsById, recomputes nextMeta
        // from that stale snapshot, and silently overwrites the previous cell
        // entries — only the LAST write per batch survives. Updating the
        // overlay synchronously here means the next handler sees the merged
        // state. dispatch() updates Redux for the React render layer; the
        // overlay update keeps the executor's view fresh too.
        setLocalOcc(effect.itemId, { ...occ, meta: nextMeta });
        updateOccurrence({ dispatch: socketDispatch, socket, occurrence: { id: effect.itemId, meta: nextMeta } });
        break;
      }

      case "UPDATE_ITEM_TEXTMAP": {
        if (!effect.itemId) break;
        updateOccurrence({ dispatch: socketDispatch, socket, occurrence: { id: effect.itemId, textmap: effect.textmap } });
        // AFTER the dispatch: an op's textmap write must reach an editor that is
        // focused or was just clicked — often by the very click that fired the op.
        markOperationWrite(effect.itemId);
        break;
      }

      case "UPDATE_ITEM_LABEL": {
        // Per-placement label override (occurrence.label). The renderer prefers
        // it over module.label, so an op can rename one placement (date-prefix
        // goal/tracker labels) without touching the shared template. Mirror into
        // the overlay so a same-batch re-read sees the new label; dedup vs the
        // current value so steady-state fires emit nothing.
        if (!effect.itemId) break;
        const occOverlay = mergedOccsOverlay(state.occurrencesById);
        const occ = occOverlay[effect.itemId];
        const nextLabel = effect.label ?? null;
        if (occ && (occ.label ?? null) === nextLabel) break;
        if (occ) setLocalOcc(effect.itemId, { ...occ, label: nextLabel });
        updateOccurrence({ dispatch: socketDispatch, socket, occurrence: { id: effect.itemId, label: nextLabel } });
        break;
      }

      case "UPDATE_ITEM_OWN_STYLE": {
        // Single-key write into occurrence.ownStyle — same shape as the
        // settings menu's StyleEditor produces (which writes the whole
        // ownStyle object on the module). Here we write per-occurrence,
        // partial-merge so writing `.bg` doesn't clobber `.opacity` etc.
        const occOverlay = mergedOccsOverlay(state.occurrencesById);
        const occ = occOverlay[effect.itemId];
        if (!occ || !effect.styleKey) break;
        const nextOwnStyle = { ...(occ.ownStyle || {}), [effect.styleKey]: effect.value };
        setLocalOcc(effect.itemId, { ...occ, ownStyle: nextOwnStyle });
        updateOccurrence({ dispatch: socketDispatch, socket, occurrence: { id: effect.itemId, ownStyle: nextOwnStyle } });
        break;
      }

      case "UPDATE_ITEM_FIELD_VISIBILITY": {
        // Per-occurrence {mode, fieldIds} — which of a tile's bound fields
        // actually render. `fieldVisibility` is a declared top-level key on the
        // Occurrence schema, so the generic update_occurrence persists it; this
        // goes through the same updateOccurrence helper as ownStyle above rather
        // than a bespoke socket event.
        const occOverlay = mergedOccsOverlay(state.occurrencesById);
        const occ = occOverlay[effect.itemId];
        if (!occ) break;
        const nextVis = effect.value ?? null;
        setLocalOcc(effect.itemId, { ...occ, fieldVisibility: nextVis });
        updateOccurrence({ dispatch: socketDispatch, socket, occurrence: { id: effect.itemId, fieldVisibility: nextVis } });
        break;
      }

      case "UPDATE_ITEM_FEED": {
        // A container's whole feed object (applyUpdate `$x.feed`). Same path as the header's
        // Data › Feed section: updateOccurrence, then a feed sync so the copies follow.
        const occOverlay = mergedOccsOverlay(state.occurrencesById);
        const occ = occOverlay[effect.itemId];
        if (!occ) break;
        const nextFeed = effect.value ?? null;
        if (JSON.stringify(occ.feed ?? null) === JSON.stringify(nextFeed)) break; // unchanged: write nothing
        setLocalOcc(effect.itemId, { ...occ, feed: nextFeed });
        updateOccurrence({ dispatch: socketDispatch, socket, occurrence: { id: effect.itemId, feed: nextFeed } });
        scheduleFeedSync();
        break;
      }

      case "UPDATE_ITEM_FILTER_OVERRIDE": {
        // Move (or clear, with a null value) one key of an occurrence's own
        // filter override. Goes through updateOccurrenceFilterOverride so the
        // NavigationOp cascade fires for this occurrence AND every descendant
        // still inheriting — the same path a nav widget takes.
        const occOverlay = mergedOccsOverlay(state.occurrencesById);
        const occ = occOverlay[effect.itemId];
        if (!occ || !effect.fieldId) break;
        const nextOverride = { ...(occ.filterOverride || {}) };
        if (effect.value == null) delete nextOverride[effect.fieldId];
        else nextOverride[effect.fieldId] = effect.value;
        setLocalOcc(effect.itemId, { ...occ, filterOverride: nextOverride });
        updateOccurrenceFilterOverride({
          dispatch: socketDispatch, socket,
          // `id`, NOT `occurrenceId` — the helper destructures `{ id }` and
          // bails on `if (!id) return`. Passing the wrong key made this whole
          // effect a silent no-op, so NO operation could ever move a page's
          // filter override. That is why `Grid: Snap Filter To Today` stamped
          // its "Last Opened" marker every morning (a plain UPDATE_ITEM_FIELD,
          // which works) while the Day Page and Schedule pages stayed pinned to
          // the previous day — and why the day column for today never built.
          // Every UI call site (ui/FiltersSection.jsx) already passes `id`,
          // which is why navigating a date BY HAND always worked.
          id: effect.itemId,
          filterOverride: nextOverride,
          occurrencesById: occOverlay,
          // Store state keeps `modules` as an ARRAY; `state.modulesById` is
          // undefined there, and the helper RETURNS before building the cascade
          // when it has no module map — every op-driven page-filter move wrote
          // its value and fired no navigation (2026-09-28).
          modulesById: state.modulesById || byIdCached(state.modules),
          navFieldId: effect.fieldId,
          date: effect.value,
        });
        break;
      }

      case "UPDATE_DISPLAY_VALUE": {
        if (!effect.fieldId) break;
        socketDispatch(setComputedValuesAction([
          { fieldId: effect.fieldId, occurrenceId: effect.itemId || null, value: effect.value },
        ]));
        break;
      }

      case "DELETE_ITEM":
        if (effect.itemId) {
          _markOpEmitted(effect.itemId);  // suppress async echo from re-firing OccurrenceDeleteOp
          // fireTrigger:false suppresses the SYNCHRONOUS OccurrenceDeleteOp +
          // tracker re-aggregation too — a deleted derived row never changes a
          // Schedule-scoped aggregate, so firing it was ~300ms of pure waste
          // per row (the post-loop ~5s freeze). See CommitHelpers.deleteOccurrence.
          deleteOccurrence({ dispatch: socketDispatch, socket, occurrenceId: effect.itemId, fireTrigger: false });
        }
        break;

      case "REMOVE_OCCURRENCE":
        _markOpEmitted(effect.occurrenceId);  // suppress async echo from re-firing OccurrenceDeleteOp
        deleteOccurrence({ dispatch: socketDispatch, socket, occurrenceId: effect.occurrenceId, fireTrigger: false });
        break;

      case "CREATE_OCCURRENCE":
        createOccurrenceInContainer({ socket, instanceId: effect.instanceId, containerId: effect.containerId, fields: effect.fields });
        break;

      case "CREATE_ITEM": {
        // Mints a new instance + (optionally) a new template. Both records are dispatched
        // optimistically and emitted to the server; the server's broadcast excludes the
        // sender, so the optimistic dispatch is what makes the originating client see
        // the new item immediately.
        const gridId = state.grid?._id || state.gridId;
        const userId = state.userId;
        if (!gridId || !userId) break;
        const inst = effect.instance;
        if (!inst?.id || !inst?.templateId) break;

        // Mint template if one was created (an applied template copy reuses its
        // node's module — `templateExists` — and only places the occurrence).
        if (effect.template?.id && !effect.templateExists) {
          // A CLONE emits `kind: srcMod.kind`, so a kindless template arrives
          // here as undefined. Defaulting that to "doc" is what minted 232
          // inert `instance/doc` modules on the live grid between 2026-08-02
          // and 08-11 — the 2026-07-29 kind removal was fixed in the CREATE
          // action and never here. One shared rule now, so the two cannot
          // disagree again.
          const newRole = effect.template.role || "container";
          const newKind = kindForNewModule(newRole, effect.template.kind);
          const newModule = {
            id: effect.template.id,
            role: newRole,
            ...(newKind ? { kind: newKind } : {}),
            label: effect.template.label || effect.template.name,
            name: effect.template.name || effect.template.label,
            userId,
            gridId,
            fieldBindings: Array.isArray(effect.template.fieldBindings) ? effect.template.fieldBindings : [],
            ...(effect.template.meta && { meta: effect.template.meta }),
            ...styleKeysOf(effect.template),
          };
          socketDispatch(createModuleAction(newModule));
          // safeEmit, like every other create_module site: it is the chokepoint
          // that queues a write while offline. A raw emit here is how an op-built
          // Schedule column reached Mongo WITHOUT its module (2026-09-19): the
          // occurrence arrived, the module did not, and the module-less column
          // then blocked every later build of that day as a duplicate.
          safeEmit(socket, "create_module", { module: newModule });
        }

        // Mint instance
        // role/kind/label are stamped directly on the occurrence so the
        // executor's $allInstances / $allContainers / $allPages filters
        // (operationExecutor.js:842-909, which read `occ.role ?? tpl?.role`)
        // include this occurrence on the next fireOperations call WITHOUT
        // needing state.modules to be up-to-date. Within a synchronous
        // cascade (e.g. updateOccurrenceFilterOverride firing one
        // NavigationOp per inheriting descendant of a page), stateRef.current
        // is the pre-cascade snapshot — newly-minted clone modules aren't
        // visible until React re-renders. Without these stamps, fires
        // #2..#N see the new occurrences with role=null, exclude them from
        // $allInstances, and the idempotency FIND in `Schedule: Build Day`
        // (server/scripts/createTestGrid.js:1217-1234) silently misses
        // them — APPLY_TEMPLATE re-runs and stacks duplicates.
        const newOcc = {
          id: inst.id,
          userId,
          moduleId: inst.templateId,
          gridId,
          parentId: inst.parentId || null,
          viewId: inst.viewId || null,
          fields: inst.fields || {},
          meta: { createdByOperation: true, ...(inst.meta || {}) },
          textmap: inst.textmap || null,
          role: effect.template?.role || null,
          kind: effect.template?.kind || null,
          // A placement of an EXISTING module carries only its own name, if it
          // has one, so renaming the module later still renames the copy.
          // A placement of an EXISTING module (templateExists, or a COPY_LINK's template:null) carries only its own
          // name, if it has one, so renaming the module later still renames the copy.
          label: (effect.templateExists || !effect.template)
            ? (inst.label || null)
            : (effect.template?.label || effect.template?.name || null),
          // Honor occurrences[] if the caller passed one (APPLY_TEMPLATE
          // sends nested children's ids so the parent is created WITH the
          // child list rather than patched via a separate UPDATE_OCCURRENCE
          // — which races against the createQueue and can get overwritten.
          occurrences: Array.isArray(inst.occurrences) ? inst.occurrences : [],
          identitySignature: inst.identitySignature || null,
          // COPY_LINK: when present, the server's update_occurrence handler
          // (server/socketHandlers/occurrences.js:91) propagates field/textmap
          // writes bidirectionally across all occurrences sharing this id.
          // Default null = independent occurrence.
          linkedGroupId: inst.linkedGroupId || null,
          // Per-occurrence filter override. Build Schedule mints day-cols
          // with `filterOverride: {dateFid: <thisDay>}` so each day-col
          // pins itself to its own date instead of inheriting the page's
          // multi-day filter.
          filterOverride: inst.filterOverride || null,
          ...(inst.fieldVisibility ? { fieldVisibility: inst.fieldVisibility } : {}),
        };
        socketDispatch(createOccurrenceAction(newOcc));
        setLocalOcc(newOcc.id, newOcc);

        // Mark op-created occurrences so the server's own-echo
        // (occurrence_created) does NOT re-fire OccurrenceCreateOp for them in
        // onOccurrenceCreated. CREATE_ITEM emits create_occurrence directly
        // (it does not route through CommitHelpers.createOccurrence's optimistic
        // fire), so without this the echo of every op-minted row/card/copy
        // re-triggers the rebuild op → it creates more → emits → echoes → an
        // unbounded async create loop (the create_occurrence server flood that
        // froze the app). Cleared by onOccurrenceCreated on echo; 5s fallback in
        // case the echo never arrives (offline).
        optimisticFiredSet.add(newOcc.id);
        setTimeout(() => optimisticFiredSet.delete(newOcc.id), 5000);
        _markOpEmitted(newOcc.id);  // durable suppression — survives long rAF-stretched cascades (see cycle breaker)

        // Optimistically append to the parent's occurrences[] — server auto-pushes
        // server-side, but its broadcast excludes the sender. localOccsById is preferred
        // over state.occurrencesById since state is frozen for the entire op pass.
        if (newOcc.parentId) {
          const parent = localOccsById[newOcc.parentId] || state.occurrencesById?.[newOcc.parentId];
          if (parent && !(parent.occurrences || []).includes(newOcc.id)) {
            const current = Array.isArray(parent.occurrences) ? parent.occurrences : [];
            const insertAt = typeof inst.insertAtIndex === "number" ? inst.insertAtIndex : current.length;
            const next = [...current];
            next.splice(insertAt, 0, newOcc.id);
            updateOccurrence({
              dispatch: socketDispatch,
              socket,
              occurrence: { id: newOcc.parentId, occurrences: next },
              emit: false,
            });
            setLocalOcc(newOcc.parentId, { ...parent, occurrences: next });
          }
        }

        safeEmit(socket, "create_occurrence", {
          occurrence: {
            ...newOcc,
            ...(typeof inst.insertAtIndex === "number" && { insertAtIndex: inst.insertAtIndex }),
          },
        });
        // Same module-binding contract as CommitHelpers.createOccurrence —
        // op-emitted CREATE_ITEM doesn't route through that function, so the
        // ensure step runs here. Idempotent.
        ensureModuleBindingsForOccurrenceFields({
          dispatch: socketDispatch, socket, occurrence: newOcc,
        });
        fireOpCreateTrigger(newOcc);
        break;
      }

      case "UPDATE_MODULE": {
        const mod = (state.modules || []).find(m => m.id === effect.moduleId);
        if (!mod) break;
        const patch = effect.patch || {};
        const merged = { ...mod, ...patch };
        // Deep-merge nested style objects so UPDATE_STYLE patches one key without wiping others
        if (patch.ownStyle) merged.ownStyle = { ...(mod.ownStyle || {}), ...patch.ownStyle };
        if (patch.behavior) merged.behavior = { ...(mod.behavior || {}), ...patch.behavior };
        updateModule({ dispatch: socketDispatch, socket, module: merged });
        break;
      }

      case "DELETE_MODULE":
        deleteModule({ dispatch: socketDispatch, socket, moduleId: effect.moduleId });
        break;

      case "UPDATE_OCCURRENCE":
        // Used by APPEND_TO_DOC, SET_TEXTMAP, COPY_LINK's source-stamp,
        // LINK_OCCURRENCE_TO_PARENT, etc. — updates occurrence directly.
        //
        // MIRROR TO localOccsById (2026-05-25) — without this, the next
        // synchronous fireOperations call reads stale data because
        // _cachedBaseOccsById only refreshes when state.occurrences gets
        // a new array reference (React batches dispatches across the
        // current tick). Symptom this fixes: Table:Build's COPY_LINK
        // mints `lg-<src.id>` on a new row copy AND emits
        // UPDATE_OCCURRENCE on the source to stamp the same lg back.
        // The dispatch + socket emit land eventually, but the source
        // patch never reaches localOccsById, so when Table:Build fires
        // again ~10ms later (from the next OccurrenceCreateOp /
        // MeasureOp) it reads source.linkedGroupId === null,
        // existence-checks fail, and it deletes every row it just
        // created. Merging the patch into localOccsById here closes
        // that gap — the next fire sees the freshly-stamped source.
        if (effect.occurrence?.id) {
          const prev = localOccsById[effect.occurrence.id];
          if (prev) {
            setLocalOcc(effect.occurrence.id, { ...prev, ...effect.occurrence });
          }
          updateOccurrence({ dispatch: socketDispatch, socket, occurrence: effect.occurrence, occurrencesBase: effect.occurrencesBase || null });
        }
        break;

      case "CREATE_FOLDER":
        safeEmit(socket, "create_folder", {
          folder: {
            id: effect.folderId,
            name: effect.name,
            parentId: effect.parentId || null,
            folderType: effect.folderType || "normal",
            sortOrder: 0,
            isExpanded: true,
          },
          gridId: state.grid?._id || state.gridId,
        });
        break;

      case "OPEN_URLS": {
        const { opened, blocked } = openUrls(effect.urls);
        if (blocked) toast(`${blocked} of ${opened + blocked} links were blocked — allow pop-ups for this site, then press it again.`);
        break;
      }

      case "UPDATE_VIEW": {
        // Through updateView, like a page picked by hand: the panel changes AT ONCE (it only emitted, so a button's
        // "show the Albums board here" waited for the server's echo) and Back remembers where it was.
        const existing = (state.views || []).find((v) => v?.id === effect.viewId) || { id: effect.viewId };
        updateView({ dispatch: socketDispatch, socket, view: { ...existing, ...effect.patch, id: effect.viewId }, emit: true });
        break;
      }

      case "CREATE_OCCURRENCE_AT":
        // PREPEND_OCCURRENCE variant — position 0
        safeEmit(socket, "create_occurrence_in_container", {
          instanceId: effect.instanceId,
          containerId: effect.containerId,
          position: effect.position ?? 0,
          fields: effect.fields || {},
        });
        break;

      case "ADD_TO_POOL": {
        // Create a new instance module + place in pool container
        const instanceId = globalThis.crypto?.randomUUID?.() ?? String(Date.now());
        const gridId = state.grid?._id || state.gridId;
        const userId = state.userId;
        if (gridId && userId) {
          createInstanceInContainer({
            dispatch: socketDispatch,
            socket,
            containerId: effect.poolId,
            instance: { id: instanceId, role: "instance", kind: "board", label: effect.label || "New Item", userId, gridId, fieldBindings: [] },
            emit: true,
          });
        }
        break;
      }

      case "REMOVE_FROM_POOL": {
        // Find the canonical pool occurrence inside the pool container's occurrences list
        const { moduleId, poolId } = effect;
        const poolContainerOcc = Object.values(localOccsById).find(
          o => o.moduleId === poolId
        ) || Object.values(state.occurrencesById || {}).find(
          o => o.moduleId === poolId
        );
        const childOccIds = poolContainerOcc?.occurrences || [];
        const poolOcc = childOccIds
          .map(id => localOccsById[id] || state.occurrencesById?.[id])
          .find(o => o && o.moduleId === moduleId);
        if (poolOcc) {
          deleteOccurrence({ dispatch: socketDispatch, socket, occurrenceId: poolOcc.id });
        }
        break;
      }

      case "HIDE_OCCURRENCE":
        safeEmit(socket, "update_occurrence_hidden", { occurrenceId: effect.occurrenceId, hidden: true });
        break;

      case "SHOW_OCCURRENCE":
        safeEmit(socket, "update_occurrence_hidden", { occurrenceId: effect.occurrenceId, hidden: false });
        break;

      case "SCROLL_TO": {
        // An onLoad op runs during hydration, so the target is usually NOT in
        // the DOM yet — its page may still be mounting (measured: a schedule
        // slot appears well after the sweep). jumpToOccurrence returns false
        // when it can't find the node, so poll until it lands, then stop.
        // Bounded so a target that never renders (page not open in any panel)
        // costs a handful of cheap lookups and gives up silently.
        if (!effect.itemId) break;
        const { itemId, block } = effect;
        // A scroll the USER caused (a button press → form → Create, applied inside their action) may open the one
        // long list holding its row — the targeted expand, which grows only that list. An automatic run (the on-load
        // "scroll to now") never expands: that once opened the 1,202-row People board on every load (2026-09-26).
        const fromGesture = !!getActionId();
        // ...AND IT GIVES UP THE MOMENT THE USER TAKES OVER. The poll runs for
        // ~6s, the ops arrive in waves over most of a minute on the device, and
        // the target can land while a finger is already down — reported from
        // the device as two drags in a row that would not drop, because this
        // scroll fired mid-gesture and cancelled them. See the header of
        // `helpers/autoScrollOnLoad.js` for why it ABANDONS rather than
        // deferring until the drag ends.
        autoScrollWhenReady({
          // A courtesy scroll must never open every long list to find its
          // target (expandWindows: false — see jumpToOccurrence).
          jump: () => jumpToOccurrence(itemId, { scrollBlock: block || "center", expandWindows: fromGesture }),
          isUserBusy: () => typeof window !== "undefined" && !!window.__moduli_interacting,
          schedule: (fn, ms) => setTimeout(fn, ms),
          unschedule: (t) => clearTimeout(t),
          subscribe: browserTakeoverSubscription(),
        });
        break;
      }

      case "SET_FILTER": {
        const plan = applySetFilterEffect(effect, state);
        if (!plan) break;
        socketDispatch(setFilterNavAction(plan.navValue.key, plan.navValue.value));
        if (plan.gridId) {
          socketDispatch(updateGridAction({ gridId: plan.gridId, grid: plan.gridPatch }));
          // THE PAYLOAD KEY IS `grid`, AND SENDING `patch` SILENTLY DID NOTHING.
          // `update_grid` reads the patch from `payload.grid`, falling back to
          // the top-level rest of the payload — so `{ gridId, patch: {...} }`
          // resolved to `{ patch: {...} }`, which Mongoose strict mode drops
          // whole. The local dispatch still moved, so the date changed on
          // screen and reverted on the next load when `full_state` sent the
          // stored value back. `CommitHelpers.updateGrid` has always used
          // `grid`, and its test pins that shape; these two emits were the
          // outliers. Measured 2026-08-18: grid filter stuck nine days back
          // while the client showed today.
          safeEmit(socket, "update_grid", { gridId: plan.gridId, grid: plan.gridPatch });
        }
        break;
      }

      default:
        break;
    }
  }

  // Memoized maps — rebuilt only when the source arrays change (by reference)
  let _cachedFieldsById = null, _lastFields = null;
  let _cachedOperationsById = null, _lastOperations = null;
  let _cachedBaseOccsById = null, _lastOccurrences = null;
  let _cachedModulesById = null, _lastModules = null;

  // Defensive cap on synchronous fire→effect→fire recursion. A pipeline
  // can write a field via UPDATE_ITEM_FIELD, which lands in CommitHelpers'
  // setOccurrenceFieldValue, which calls operationsBridge.fireOperations
  // ("MeasureOp",…) again — if another op listens on that same field, the
  // chain becomes self-feeding and blows the stack ("too much recursion").
  // Real op chains should converge well under this limit; a higher number
  // here just hides the bug longer. 8 is plenty for legitimate cascades.
  let _fireDepth = 0;
  const _FIRE_DEPTH_LIMIT = 8;
  // When a single filter change fans out into many top-level NavigationOp fires
  // (CommitHelpers.updateOccurrenceFilterOverride emits one per inheriting
  // descendant), this holds a per-cascade Set of opIds that have already run so
  // each matching op fires ONCE for the whole cascade. Non-null only for the
  // duration of fireOperationsBatch; applied only to depth-1 fires so nested
  // op-triggered fires (MeasureOp/OccurrenceCreateOp from effects) are untouched.
  let _navCascadeFiredOps = null;
  // When non-null, fireOperations at depth 0 queues into this array instead of
  // executing immediately. endDropBatch flushes it after rAF so the browser can
  // paint the drop result before any op work begins.
  let _dropBatchFires = null;
  // Fires held for the duration of a DRAG (not just the drop) — the queue, its
  // dedupe key and its fail-safe cap live in helpers/interactionHold.js, with
  // the measurement that motivated them.
  // ── A TICK'S SWEEP MAY BE SLICED SO A CLICK CAN LAND BETWEEN OPS ────────
  //
  // User, 2026-09-06: *"i click on the first complete, then try to mark 3
  // others and it lags and doesnt actually set them complete for like 3
  // seconds"*, and *"i at least just want the input to update right when i
  // click it"*.
  //
  // Measured on the live grid, read-only: long tasks of **633ms**, and a 0ms
  // timer delayed by **514ms** while one runs. That is why no handler-level fix
  // works — while the thread is inside a sweep the click cannot be DISPATCHED,
  // so `Field.handleChange`'s `setLocalValue` never runs and the switch cannot
  // paint. Four ticks queue four sweeps, which is the reported ~3 seconds.
  //
  // Deferring the work was tried and REVERTED the same morning ("it feels worse
  // now"): it moved the block rather than removing it, and released it in one
  // lump right when the user stopped. The work has to become INTERRUPTIBLE.
  //
  // `runMatchingOperationsSliced` already does that — one generator body, two
  // drivers, equivalence-tested against the synchronous one over the live
  // grid's own pipelines (2026-09-03 (2)), and already driving the load sweep.
  // This points a TICK's deferred continuation at it too.
  //
  // OFF-SWITCH WITHOUT A DEPLOY: `window.__noTickSlice = true`, or
  // `?tickSlice=off`. Same posture as `?effectSlice=` — a perf change to the
  // shared execute path must be revertible by the person feeling it.
  const SLICE_BUDGET_MS = 32;
  const _tickSliceOff = () => {
    if (typeof window === "undefined") return true;
    if (window.__noTickSlice) return true;
    try { return new URLSearchParams(window.location.search).get("tickSlice") === "off"; }
    catch { return false; }
  };
  // Set for exactly one `_fireOperationsInner` call, by the continuation that
  // wants slicing. Identity-matched on the transaction so a nested fire during
  // the sweep can never pick it up by accident.
  let _slicedSweep = null;
  let _navSweepGen = 0;   // bumped by each sliced date-step sweep; an older one applies nothing

  const _interactionHold = makeInteractionHold({
    onCap: (held) => drainFires(held, { label: "drag-hold-cap" }),
  });
  // Throttle the depth-cap warning per (transactionType + fieldId + occurrenceId)
  // so a runaway cycle doesn't flood the console.
  const _fireWarnAt = new Map();

  // A trigger with `waitMs` runs its op once events have stopped for that long,
  // with the LAST event (operationExecutor.runMatchingOperations).
  const _debounceTimers = new Map();
  function debounceOpRun(opId, waitMs, transactionType, transaction) {
    clearTimeout(_debounceTimers.get(opId));
    _debounceTimers.set(opId, setTimeout(() => {
      _debounceTimers.delete(opId);
      fireOperations(transactionType, { ...transaction, _onlyOpId: opId });
    }, waitMs));
  }

  // A row an OPERATION creates fires the onAdd / onCreate triggers too, when the operation ran from the user's own
  // gesture — a button press, a form, an edit (user, 2026-10-31: "the operations should work for all onAdd buttons
  // as well … if its like an onAdd or onCreate trigger"). Before, only a row the user made by hand fired them, so a
  // task made by the "New task" button never reached Schedule › Todo until a reload.
  //   - Not for the app's own writes (the load sweep, schedules, feed copies run DERIVED, or with no action open):
  //     a load's ~50 rows per day column firing every onAdd tracker is the storm the cycle breaker exists for.
  //   - ONE level: rows made by the operations THIS fire runs do not fire again. That is what keeps an onAdd op
  //     that itself creates from looping (the 2026 create_occurrence flood).
  // Deferred a task so the creating operation has finished applying its effects (the parent's list, its fields).
  let _opCreateFireDepth = 0; // > 0 while an op-create fire (and any sweep it started) is still applying
  function fireOpCreateTrigger(occ) {
    if (!occ?.id || _opCreateFireDepth > 0) return;
    if (isDerived() || !getActionId()) return;
    if (occ.meta?.feedSourceId) return;
    const captured = captureAction();
    retainAction(captured);
    setTimeout(() => {
      runInAction(captured, () => {
        _opCreateFireDepth += 1;
        let res;
        const done = () => { _opCreateFireDepth -= 1; releaseAction(captured); };
        try {
          const ancestors = operationsBridge.getAncestorChain?.(occ.id) || { ids: [], labels: [] };
          res = fireOperations("OccurrenceCreateOp", {
            type: "OccurrenceCreateOp",
            occurrenceId: occ.id,
            instanceId: occ.moduleId,
            containerId: occ.parentId,
            gridId: occ.gridId,
            fields: occ.fields || {},
            _ancestorIds: ancestors.ids,
            _ancestorLabels: ancestors.labels,
            _fromOperation: true,
          });
        } finally {
          // A large sweep is sliced and applies its effects later; the guard holds until then, or a row made by an
          // op this fire ran would fire again once the depth had already dropped.
          if (res?.__sliced?.then) res.__sliced.then(done, done); else done();
        }
      });
    }, 0);
  }

  function fireOperations(transactionType, transaction) {
    if (isSnapshotMode()) return; // the grid on screen is a boot snapshot (state/snapshotMode)
    if (isPassiveWindow()) return; // the headset's control panel (helpers/passiveWindow)
    // During a drop batch (beginDropBatch active), collect top-level fires instead
    // of executing them synchronously. endDropBatch flushes them after rAF so the
    // browser paints the visual drop result before any operation work runs.
    if (_dropBatchFires !== null && _fireDepth === 0) {
      _dropBatchFires.push({ transactionType, transaction });
      return;
    }
    // ── AND FOR THE WHOLE DRAG, NOT ONLY THE DROP ────────────────────────────
    // The drop batch has always deferred the fires a DROP causes. It does
    // nothing about fires arriving from somewhere else WHILE the finger is
    // down — and on the device that is the larger number by far. User's own
    // capture, a drag begun 13s after a page load:
    //
    //     opSweeps=19 opMs=3404
    //     opBy=[load:1x2544ms/231fx  MeasureOp:11x532ms  MeasureOp:6x278ms]
    //     longTasks=152(27966ms)      <- 47% of a 59-second drag
    //
    // A 2,544ms sweep is a 2.5-second freeze with a finger on the screen, and
    // it is not work the drag asked for. Held here and drained when the finger
    // lifts (user, 2026-09-02: "make them not affect the drag at all").
    if (_fireDepth === 0 && _interactionHold.take(transactionType, transaction)) return;
    if (_fireDepth >= _FIRE_DEPTH_LIMIT) {
      // Skip recursive fires past the cap. Surface once per breach so the
      // user can find the op-loop without the page hard-crashing.
      // Throttle by (transactionType + fieldId + occurrenceId) so a chatty
      // loop logs once every 5s instead of flooding the console.
      const state = stateRef.current || {};
      const fieldId = transaction?.fieldId;
      const occurrenceId = transaction?.occurrenceId;
      const field = fieldId ? (state.fields || []).find(f => f.id === fieldId) : null;
      const occ = occurrenceId ? (localOccsById[occurrenceId] || (state.occurrences || []).find(o => o.id === occurrenceId)) : null;
      const module = occ ? (state.modules || []).find(m => m.id === occ.moduleId) : null;
      const key = `${transactionType}|${fieldId || ""}|${occurrenceId || ""}`;
      const now = Date.now();
      const lastAt = _fireWarnAt.get(key) || 0;
      if (now - lastAt > 5000) {
        _fireWarnAt.set(key, now);
        // Find candidate ops that could form a loop:
        //   - MeasureOp (field write): trigger-on-field AND write-that-field
        //   - OccurrenceCreateOp / OccurrenceDeleteOp: trigger on the matching
        //     onAdd/onDelete event AND emit a CREATE/DELETE/COPY_LINK in
        //     their pipeline (occurrences_written via introspection).
        const ops = state.operations || [];
        let suspects = [];
        try {
          const fieldsById = {};
          for (const f of (state.fields || [])) fieldsById[f.id] = f;
          const opsById = {};
          for (const o of ops) opsById[o.id] = o;
          const introspect = analyzeAllOperations(opsById, { fieldsById });
          if (fieldId) {
            suspects = ops.filter(o => {
              const rec = introspect[o.id] || {};
              const triggers = (o.triggerObjects || []).some(t => t?.fieldId === fieldId);
              const writes = (rec.fields_written || []).includes?.(fieldId);
              return triggers && writes;
            }).map(o => o.name);
          } else if (transactionType === "OccurrenceCreateOp" || transactionType === "OccurrenceDeleteOp") {
            const wantEvent = transactionType === "OccurrenceCreateOp" ? "onAdd" : "onDelete";
            suspects = ops.filter(o => {
              const rec = introspect[o.id] || {};
              const triggers = (o.triggerObjects || []).some(t => t?.eventType === wantEvent);
              const mutates = (rec.occurrences_written || []).length > 0;
              return triggers && mutates;
            }).map(o => o.name);
          }
        } catch (_) { /* analysis is best-effort */ }
        console.warn(
          `[operations] fire depth cap hit (${_FIRE_DEPTH_LIMIT}) — skipping ${transactionType}. ` +
          `field="${field?.name || fieldId || "?"}" occ="${occurrenceDisplayLabel(occ, module) || occurrenceId || "?"}" value=${JSON.stringify(transaction?.value)}` +
          (suspects.length ? ` — candidate looping ops: ${suspects.join(", ")}` : ""),
          { transactionType, transaction, fieldId, occurrenceId, field, occ, module, suspects }
        );
      }
      return;
    }
    // A DATE STEP'S SWEEP IS SLICED TOO (2026-11-22: "lets try to improve the drawing" — the step froze the page ~1.5s
    // in one task while the panels' loaders were up). Same driver as a tick's (runMatchingOperationsSliced): the
    // computation yields every SLICE_BUDGET_MS, the effects still apply together at the end. A newer date step
    // supersedes it: each NavigationOp sweep takes a generation, and one that finishes after a newer step began
    // applies nothing — the newer sweep recomputes everything for the date now on screen.
    // Off: `window.__noNavSlice = true`, or the tick switches (`__noTickSlice`, `?tickSlice=off`).
    if (transactionType === "NavigationOp" && _fireDepth === 0 && !_slicedSweep && !_tickSliceOff()
        && !(typeof window !== "undefined" && window.__noNavSlice)) {
      const navGen = ++_navSweepGen;
      const savedApplying = snapshotOpsApplying();
      const captured = captureAction();
      const wrap = (fn) => {
        const prev = _fireDepth;
        _fireDepth = 1;
        const releaseApplying = markOpsApplying(savedApplying);
        try { return runInAction(captured, fn); }
        finally { releaseApplying(); _fireDepth = prev; }
      };
      _slicedSweep = { type: transactionType, tx: transaction, wrap, navGen };
      _fireDepth++;
      try { return _fireOperationsInner(transactionType, transaction); }
      finally { _fireDepth--; _slicedSweep = null; }
    }
    _fireDepth++;
    try {
      return _fireOperationsInner(transactionType, transaction);
    } finally {
      _fireDepth--;
    }
  }

  function _fireOperationsInner(transactionType, transaction) {
    const state = stateRef.current || {};
    const operations = state.operations || [];
    const fields = state.fields || [];
    const occurrences = state.occurrences || [];
    const modules = state.modules || [];


    // Rebuild fieldsById only when fields array changes
    if (fields !== _lastFields) {
      _cachedFieldsById = {};
      for (const f of fields) _cachedFieldsById[f.id] = f;
      _lastFields = fields;
    }
    // Rebuild operationsById only when operations array changes
    if (operations !== _lastOperations) {
      _cachedOperationsById = {};
      for (const o of operations) _cachedOperationsById[o.id] = o;
      _lastOperations = operations;
    }
    // Rebuild base occurrencesById only when occurrences array changes
    if (occurrences !== _lastOccurrences) {
      _cachedBaseOccsById = {};
      for (const o of occurrences) {
        const id = o.id || o._id?.toString?.();
        if (id) _cachedBaseOccsById[id] = o;
      }
      _lastOccurrences = occurrences;
    }
    // Rebuild modulesById only when modules array changes
    if (modules !== _lastModules) {
      _cachedModulesById = {};
      for (const m of modules) {
        if (m?.id) _cachedModulesById[m.id] = m;
      }
      _lastModules = modules;
    }
    // Overlay localOccsById on top of cached base (localOccsById is always fresh).
    // Deleted occurrences are NOT re-injected here — a delete transaction
    // carries its own `_occurrenceSnapshot` for $trigger.occurrence enrichment
    // (operationExecutor), so tracker recounts see post-delete state.
    //
    // ── THE MERGE IS CACHED, because it was the largest cost in the sweep ──
    // Everything above this line is already keyed on an array identity; this
    // last step was not, and it copies **21,766 keys** on poms grid. One
    // `Completed` toggle produces ~80 fires, so that was ~1.7M property copies
    // and 80 large short-lived objects — measured as ~1.9s of the ~3.2s of
    // operation time, sitting OUTSIDE the per-op `[op-timing]` totals, which is
    // why it hid for so long.
    //
    // Both this and `applyOperationEffect` now go through `mergedOccsOverlay`,
    // so the two cannot drift — which is exactly what happened last time: the
    // 2026-08-25 (9) fix landed here and the seven identical rebuilds in
    // `applyOperationEffect` were left copying 21k keys for another four days.
    //
    // That fix FINGERPRINTED the local overlay rather than version-counting it,
    // on the grounds that ~20 scattered assignment sites made a missed bump too
    // easy. The risk was real; the remedy is a chokepoint, not a scan — see
    // `setLocalOcc` above. And the fingerprint's premise ("tiny, a couple of
    // dozen entries during a cascade") is false on the load sweep, where
    // localOccsById holds every occurrence on the grid.
    const occurrencesById = mergedOccsOverlay(_cachedBaseOccsById);

    // ── DIAG: fire entry log ────────────────────────────────────────────────
    // Each top-level fire (depth=1) logs trigger + matched-op preview so the
    // user can spot which trigger is producing the create flood. Nested fires
    // (depth>1) log condensed so cascades are visible without console spam.
    const _tFire0 = performance.now();
    const _diagDepth = _fireDepth;
    const _diagTriggerSummary = transaction ? (
      transaction.occurrenceId ? `occ=${String(transaction.occurrenceId).slice(0, 8)}` :
      transaction.fields ? `fields=${Object.keys(transaction.fields).map(s => s.slice(0, 6)).join(",")}` : "—"
    ) : "—";
    if (_diagDepth <= 2) {
      console.log(`[op-fire] depth=${_diagDepth} ${transactionType} ${_diagTriggerSummary}`);
    }

    // Cascade-dedup only applies to top-level (depth-1) fires — the burst of
    // NavigationOps from one filter change. Nested fires (effect-driven
    // MeasureOp/OccurrenceCreateOp) must NOT consult it or they'd be wrongly
    // skipped when an already-fired op legitimately re-runs under a new trigger.
    const cascadeFiredOps = _fireDepth === 1 ? _navCascadeFiredOps : null;
    const sweepCtx = { state, fieldsById: _cachedFieldsById, operationsById: _cachedOperationsById, occurrencesById, modulesById: _cachedModulesById, cascadeFiredOps,
      // Lets the executor reuse one parent map across the per-descendant sweeps
      // of a date change (operationExecutor.sweepParentMap).
      // The STRUCTURE version: a value write does not change the parent index (occOverlay.structVersion).
      _occVersion: _occOverlay.structVersion,
      _debounce: debounceOpRun };
    const sweepCbs = makeOpNotificationCallbacks(pushTxNotification, () => ({ fieldsById: _cachedFieldsById, occurrencesById, modulesById: _cachedModulesById }));

    // ── THE SWEEP MAY YIELD, AND EVERYTHING AFTER IT IS SHARED ─────────────
    // Split so a SLICED sweep can reuse the application half verbatim. Writing
    // a second copy of it is how the two drift — and this half carries the
    // cycle guard, the per-effect try/catch and the computed-value dispatch,
    // every one of which was added for a defect this file records.
    if (_slicedSweep && _slicedSweep.type === transactionType && _slicedSweep.tx === transaction) {
      // CAPTURE THE WRAP. `run()` clears `_slicedSweep` in its own `finally`,
      // which happens before the first yield resolves — reading it from the
      // continuation threw `Cannot read properties of null`.
      const wrap = _slicedSweep.wrap;
      const navGen = _slicedSweep.navGen;
      // When the sweep began, in the units a field write is stamped with.
      const startedAt = Date.now();
      return { __sliced: runMatchingOperationsSliced(
        operations, transactionType, transaction, sweepCtx, sweepCbs,
        { budgetMs: SLICE_BUDGET_MS, wrap, ...(navGen != null ? { cancelled: () => navGen !== _navSweepGen } : {}) },
      ).then((ups) => {
        if (navGen != null && navGen !== _navSweepGen) return [];   // a newer date step took over
        return wrap(() => _applyFireUpdates(ups, { state, transactionType, occurrencesById, tFire0: _tFire0, diagDepth: _diagDepth, startedAt, trigger: transaction }));
      }) };
    }
    return _applyFireUpdates(
      runMatchingOperations(operations, transactionType, transaction, sweepCtx, sweepCbs),
      { state, transactionType, occurrencesById, tFire0: _tFire0, diagDepth: _diagDepth });
  }

  // Everything that happens to a sweep's updates. Called by BOTH drivers.
  function _applyFireUpdates(allUpdates, { state, transactionType, occurrencesById, tFire0, diagDepth, startedAt = null, trigger = null }) {
    const _tFire0 = tFire0;
    const _diagDepth = diagDepth;
    // A SLICED sweep yields between slices and applies its effects at the end —
    // seconds later on a big grid. A field written after it began (an edit, or a
    // newer run of the same op) holds a NEWER answer than the sweep computed, and
    // writing the sweep's over it put a stale number back: a Completion Rate tile
    // went 50 -> 0 right after the user unticked a task (2026-10-03). Such
    // writes are dropped; the newer value already reflects later state.
    if (startedAt != null) allUpdates = dropStaleFieldWrites(allUpdates, startedAt, trigger);

    // Separate display updates (computedValues) from real CRUD effects
    const displayUpdates = allUpdates.filter(u => !u._effect);
    const effects = allUpdates.filter(u => u._effect);

    // ── DIAG: per-op effect counts ─────────────────────────────────────────
    // Groups effects by their producing op and tallies by type. Reveals which
    // op is responsible for which slice of the work in a single line per op.
    if (effects.length > 0) {
      const byOp = new Map();
      for (const eff of effects) {
        const sid = eff._sourceOpId || "?";
        if (!byOp.has(sid)) byOp.set(sid, {});
        const counts = byOp.get(sid);
        counts[eff._effect] = (counts[eff._effect] || 0) + 1;
      }
      for (const [sid, counts] of byOp) {
        const op = _cachedOperationsById[sid];
        const opName = op?.name || String(sid).slice(0, 8);
        const summary = Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(" ");
        console.log(`[op-effects] depth=${_diagDepth} "${opName}" ${summary}`);
      }
    }

    if (displayUpdates.length > 0) {
      dispatch(setComputedValuesAction(displayUpdates));
    }
    // Mark EVERY op that produced effects in this batch as "applying" for the
    // WHOLE application phase (not per-effect). Any OccurrenceCreateOp/DeleteOp/
    // MeasureOp these effects synchronously fire (via createOccurrence /
    // deleteOccurrence / setOccurrenceFieldValue) then can't re-trigger ANY of
    // these ops — including cross-loops (Table→Canvas→Table). Per-effect marking
    // was too granular: while applying op A's effect, op B (also in this batch)
    // was unmarked and re-ran once per effect, re-creating occurrences in a loop.
    // Ops with a DIFFERENT trigger that didn't run in this batch are NOT marked,
    // so legitimate A→B cross-trigger chains still fire.
    const batchOpIds = [...new Set(effects.map(e => e._sourceOpId).filter(Boolean))];
    for (const sid of batchOpIds) setOpApplyingEffects(sid, true);
    // ── AN OP'S WRITES BELONG TO THE GESTURE THAT CAUSED THEM, OR TO NOBODY ──
    // With a user action open (a tick, a drop) the effects join it, so one
    // Ctrl+Z takes the gesture and its consequences back together. With NONE
    // open — a toolbar date step, a scheduler tick, another tab's echo — every
    // write helper opened an action of its own: stepping the date once put each
    // relabelled tracker tile on the undo stack as "Updated item" and stamped
    // the page `meta.userTouched` (measured on prod, 2026-10-18). Those writes
    // are the app's bookkeeping, so they are derived.
    const applyAll = () => {
      // Same per-effect guard as the full_state path above, and for the same
      // reason: a throw here used to discard every remaining effect in the batch.
      for (const eff of effects) {
        try {
          applyOperationEffect(eff, state);
        } catch (err) {
          console.error(`[fireOperations] effect ${eff?._effect} threw — continuing`, err, eff);
        }
      }
    };
    try {
      if (getActionId()) applyAll(); else runDerived(applyAll);
    } finally {
      for (const sid of batchOpIds) setOpApplyingEffects(sid, false);
    }

    if (_diagDepth <= 2 && effects.length > 0) {
      console.log(`[op-fire-done] depth=${_diagDepth} ${transactionType} ${Math.round(performance.now() - _tFire0)}ms total=${effects.length} display=${displayUpdates.length}`);
    }
  }

  // Track optimistically-fired occurrences to prevent double-firing on server echo
  const optimisticFiredSet = new Set();
  // Deferred MeasureOp fires awaiting their post-paint continuation, keyed by
  // occurrence AND the context captured with them. See fireOperationsOptimistic.
  const _pendingMeasure = new Map();

  function fireOperationsOptimistic(transactionType, transaction, options) {
    // Mark as optimistically fired so onOccurrenceUpdated skips the duplicate.
    // THIS STAYS SYNCHRONOUS even when the fire below is deferred: the server
    // echo can beat a deferred fire, and if the set were not populated yet
    // `onOccurrenceUpdated` would fire its own MeasureOp and we would have
    // DOUBLED the work instead of moving it.
    if (transaction.occurrenceId) {
      optimisticFiredSet.add(transaction.occurrenceId);
      // Clear after 5s (server echo should arrive well before this)
      setTimeout(() => optimisticFiredSet.delete(transaction.occurrenceId), 5000);
    }

    // ── A FIELD WRITE PAINTS FIRST, THEN RECOMPUTES ───────────────────────
    // `setOccurrenceFieldValue` dispatches the optimistic value and then calls
    // this synchronously, so the browser cannot paint the tick until every
    // matching operation has run — the user watches a frozen checkbox for the
    // whole sweep. Deferring past the paint is what helpers/afterPaint.js was
    // built for (the textblock mint went 1000ms -> 30ms the same way).
    //
    // MEASURED ON ONE ROW, four runs each — comparing across DIFFERENT rows is
    // what made me briefly conclude this was a bad trade, because a cheaper row
    // fires far fewer operations:
    //
    //     no deferral        paint 3333ms · longest 3308ms · blocked ~6800ms
    //     top-level only     paint 3403ms · longest 3269ms · blocked ~7300ms
    //     nested too         paint 2535ms · longest 2218ms · blocked ~6100ms
    //
    // The win comes from deferring the NESTED fires — an operation writing a
    // field during a cascade — not the outermost one. Restricting it to
    // `_fireDepth === 0` buys nothing.
    //
    // AND THE DEPTH IS CARRIED ACROSS THE DEFERRAL, which is the whole reason
    // this is safe. `_fireDepth` is incremented synchronously around each fire,
    // so a naively deferred nested fire would run at depth 0 and the
    // `_FIRE_DEPTH_LIMIT` cap could never accumulate — a runaway op loop would
    // spin forever in separate tasks instead of tripping the guard, which is
    // exactly when the guard is needed. Restoring the depth keeps both the cap
    // and the depth-1 cascade dedup behaving as they do synchronously.
    //
    // AND THE ACTION IS CARRIED THE SAME WAY, for exactly the reason the depth
    // is. `withAction` closes synchronously, so a cascade that runs a task later
    // wrote outside it and every write minted an action of its own. Measured on
    // the live grid: one toggle produced 40-54 transactions across 201 DISTINCT
    // action ids, one document each — so Ctrl+Z undid the last derived write
    // rather than the toggle, which is why undo looked like it did nothing.
    // `retainAction` also holds back the close signal until the last
    // continuation drains, or the server would flush the buffer early and the
    // tail would become a second transaction.
    if (transactionType === "MeasureOp") {
      const savedDepth = _fireDepth;
      const captured = captureAction();
      // ── N EFFECTS MINT N TRANSACTIONS, AND EACH ONE RAN A WHOLE SWEEP ──────
      //
      // Measured on the user's tablet, 2026-09-02, on a copy-drop:
      //     OccurrenceCreateOp:1x435ms/14fx      <- the real work
      //     MeasureOp:1ve8fwc6c7k:12x523ms/0fx   <- 12 sweeps, ZERO effects
      //     MeasureOp:kg860us2nhc:7x306ms/0fx    <- 7 more, ZERO effects
      //
      // The create's 14 effects are one occurrence's tracker tiles recomputing.
      // Applying them writes 14 fields, each write mints its own MeasureOp, and
      // each MeasureOp deferred its own continuation running a FULL sweep over
      // ~68 operations. **19 sweeps for 2 occurrences, 829ms, all of it
      // emitting nothing** — the cycle guard is why they emit nothing, and it
      // cannot stop them RUNNING.
      //
      // So the writes for one occurrence are coalesced into ONE compound
      // transaction, which is exactly what `onOccurrenceUpdated` already does
      // on the echo path ("Coalesces all changed fields into ONE compound
      // MeasureOp"); `matchSubjectFilter` reads `transaction.fields[targetId]`,
      // so a field-targeted trigger still matches every field that changed.
      //
      // THE KEY CARRIES THE CONTEXT, not just the occurrence. Depth, action and
      // the applying-ops set are captured per fire and restored around the
      // continuation — merging across two different contexts would run the
      // second write under the first one's scope, which is the class of defect
      // the depth/action carry-across was written to prevent. Two writes to one
      // occurrence from genuinely different contexts stay two fires.
      // Taken ONCE and shared with the deferral below: two calls could see two
      // different sets, so the key would describe a context the continuation
      // does not restore. `snapshotOpsApplying` may return null.
      const savedApplying = snapshotOpsApplying() || [];
      const coalesceKey = measureCoalesceKey(transaction, {
        depth: savedDepth, actionId: captured, applyingKey: savedApplying.join(","),
      });
      if (coalesceKey) {
        const pending = _pendingMeasure.get(coalesceKey);
        if (pending) {
          // Merge and return: the continuation is already scheduled and has not
          // run yet, so it will pick these fields up. No second retainAction —
          // the pending entry already holds the action open.
          mergeMeasureTransaction(pending.transaction, transaction);
          return;
        }
      }
      // AND THE CYCLE GUARD, for the same reason as the depth and the action.
      // The ops currently applying effects are marked SYNCHRONOUSLY and
      // released when that application returns — a task before this
      // continuation runs. Without carrying it, a write made by an op's own
      // effect re-fires that very op, which is what the guard exists to stop.
      // Measured idle on prod: 27 MeasureOp sweeps and 3,826 field renders
      // after one load, the Workouts tracker tile re-firing ten times over.
      // The entry holds the transaction object the continuation will fire, so a
      // merge above mutates the very thing that runs.
      const entry = { transaction: { ...transaction } };
      if (coalesceKey) _pendingMeasure.set(coalesceKey, entry);
      retainAction(captured);
      const run = () => {
        // Released BEFORE the fire, so a write made during the sweep opens a
        // fresh deferral rather than merging into one already running.
        if (coalesceKey) _pendingMeasure.delete(coalesceKey);

        // The scope this fire must run under, restored around EVERY slice.
        // `runMatchingOperationsSliced` calls `wrap` per slice for exactly this
        // reason: depth, action and the applying-ops set are all restored
        // synchronously around a fire, so work resumed after a yield would
        // otherwise run at depth 0, outside the undo action, and with the cycle
        // guard released — the three things the carry-across above exists for.
        const atDepth = (d) => (fn) => {
          const prev = _fireDepth;
          _fireDepth = d;
          const releaseApplying = markOpsApplying(savedApplying);
          try { return runInAction(captured, fn); }
          finally { releaseApplying(); _fireDepth = prev; }
        };
        // Entering `fireOperations` restores the depth the synchronous path
        // enters at; the wrapper then increments it. Resumed slices and the
        // effect application must therefore restore savedDepth + 1 — the depth
        // the sweep and its application ACTUALLY run at synchronously.
        // Restoring savedDepth there instead would quietly lower every nested
        // fire by one, and `_FIRE_DEPTH_LIMIT` and the depth-1 cascade dedup
        // both key on it.
        const inScope = atDepth(savedDepth);
        const inSweep = atDepth(savedDepth + 1);

        if (!_tickSliceOff()) {
          _slicedSweep = { type: transactionType, tx: entry.transaction, wrap: inSweep };
          let out;
          try { out = inScope(() => fireOperations(transactionType, entry.transaction, options)); }
          finally { _slicedSweep = null; }
          // The action stays open until the sliced sweep AND its application
          // have finished, or the buffer flushes early and the tail becomes a
          // second undo step.
          if (out && out.__sliced) { out.__sliced.finally(() => releaseAction(captured)); return; }
          releaseAction(captured);
          return;
        }

        try { inScope(() => fireOperations(transactionType, entry.transaction, options)); }
        finally { releaseAction(captured); }
      };
      // ── THE HOLD HAS TO INTERCEPT *HERE*, NOT IN `fireOperations` ─────────
      // A nested write's continuation restores `_fireDepth = savedDepth`, and
      // savedDepth is 1 for anything an op's own effects wrote. The hold's
      // check in `fireOperations` is `_fireDepth === 0`, so it never saw them —
      // and they are the whole number. Measured on the device with the hold
      // already shipped and open for the whole drag:
      //
      //     opSweeps=30 opMs=1663
      //     opBy=[MeasureOp:kg860us2nhc:13x570ms/0fx
      //           MeasureOp:1ve8fwc6c7k:11x506ms/0fx  NavigationOp:1x370ms/26fx]
      //
      // 24 of 25 sweeps were deferred tracker recomputations at depth 1,
      // emitting ZERO effects, arriving mid-drag. Offering the CONTINUATION
      // rather than the transaction is what keeps that safe: it restores its
      // own depth, so `_FIRE_DEPTH_LIMIT` still accumulates and the depth-1
      // cascade dedup still behaves exactly as it does synchronously.
      if (_interactionHold.take(transactionType, transaction, run)) return;
      afterPaint(run);
      return;
    }
    fireOperations(transactionType, transaction, options);
  }

  // Fire a burst of related transactions (e.g. the NavigationOp fan-out a
  // single filter change emits — source page + every inheriting descendant)
  // as ONE cascade: each matching op runs only once across the whole burst.
  // The fresh per-call Set means independent filter changes never dedup
  // against each other. Routes through the optimistic path so each
  // occurrence's filterOverride echo is still de-duplicated.
  function fireOperationsBatch(transactionType, transactions) {
    if (!Array.isArray(transactions) || transactions.length === 0) return;
    const prev = _navCascadeFiredOps;
    _navCascadeFiredOps = new Set();
    try {
      for (const t of transactions) fireOperationsOptimistic(transactionType, t);
    } finally {
      _navCascadeFiredOps = prev;
    }
    // A local filter change moves the effective filter of the occurrence it was set on and everything under it,
    // so only feeds owned there need a pass. Writes the ops above made ask for their own (creates and deletes
    // through their echoes, field writes through updateOccurrence). A whole pass here cost ~0.5s per filter pick
    // on poms grid (2026-11-11).
    const underIds = transactions.map((t) => t?.occurrenceId).filter(Boolean);
    scheduleFeedSync(300, underIds.length ? { underIds } : {});
  }

  // Drop-batch: collect all top-level op fires during a drop, then flush
  // them after rAF so the browser can paint the committed drop first.
  // An action scope closing is the signal the server needs to flush its buffer
  // early; otherwise the transaction only becomes undoable on the 1500ms idle
  // timer and a quick Ctrl+Z targets the previous one.
  setActionCloseHook((actionId) => { safeEmit(socket, "close_action", { actionId }); });

  /**
   * Drain a batch of held fires: one per macrotask, with ONE shared dedup Set
   * across the burst so a Build/Tracker op that every fire would re-trigger
   * runs once. Extracted because the drop batch and the drag hold both need it
   * and two copies of a drain is how they drift — the same call this file
   * already makes about `fireOperationsBatch`.
   */
  function drainFires(batch, { label, onDone } = {}) {
    if (!batch || batch.length === 0) { onDone?.(); return; }
    const cascadeSet = new Set();
    const t0 = performance.now();
    const total = batch.length;
    const step = () => {
      const next = batch.shift();
      if (!next) {
        onDone?.();
        if (typeof window !== "undefined" && window.__dragPerf === true) {
          // eslint-disable-next-line no-console
          console.log(`[${label}] op drain done — ${total} fires, ${cascadeSet.size} ops, ${Math.round(performance.now() - t0)}ms`);
        }
        return;
      }
      const prev = _navCascadeFiredOps;
      _navCascadeFiredOps = cascadeSet;
      try {
        // A held deferral carries its own continuation, which restores the
        // depth, action scope and cycle-guard marks it was captured under
        // before firing. Calling `fireOperations` directly here would run it
        // at depth 0 under no action — the exact defects the carry-across in
        // `fireOperationsOptimistic` was written to prevent.
        if (next.run) next.run();
        else fireOperations(next.transactionType, next.transaction);
      } catch (err) {
        // One fire that throws must not strand the rest of the batch, nor the
        // undo action `onDone` closes (2026-11-06).
        console.error(`[${label}] a held op fire threw — continuing`, err);
      } finally {
        _navCascadeFiredOps = prev;
      }
      setTimeout(step, 0);
    };
    // DOUBLE rAF: one runs BEFORE the next paint, so the cascade would execute
    // in the same frame as the thing the user just did.
    requestAnimationFrame(() => { requestAnimationFrame(step); });
  }

  operationsBridge.beginInteraction = () => _interactionHold.begin();
  operationsBridge.endInteraction = () => drainFires(_interactionHold.end(), { label: "drag-hold" });

  operationsBridge.beginDropBatch = () => {
    // A drop happens with the finger still down, so the hold is open. Hand its
    // contents to the drop batch instead of draining twice: one drain, one undo
    // action, and the drop's own fires dedup against the drag's.
    const held = _interactionHold.end();
    _dropBatchFires = held.length ? held : [];
    // Open the undo action here and hold it across the WHOLE drain below, so
    // the move and every tracker write it causes land in one transaction —
    // one Ctrl+Z puts the user back where they were.
    beginAction("Moved item");
  };
  // The ONLY way a drop opens the batch: it always closes, even when the drop throws. A drop
  // that threw between a bare begin and end left `_dropBatchFires` non-null forever, and every
  // later fire in that tab — the toolbar date change's NavigationOp included — was parked in a
  // batch nothing drains (user, 2026-11-06: "daypage and schedule fail to build on future days").
  operationsBridge.runDropBatch = (fn) => {
    operationsBridge.beginDropBatch();
    try { return fn(); }
    finally { operationsBridge.endDropBatch(); }
  };
  operationsBridge.endDropBatch = () => {
    const batch = _dropBatchFires;
    _dropBatchFires = null;
    if (!batch || batch.length === 0) { endAction(); return; }
    // `endAction` closes the undo action `beginDropBatch` opened, so the move
    // and every tracker write it causes land in ONE transaction.
    drainFires(batch, { label: "drop", onDone: endAction });
  };

  // Expose on module-level bridge so CommitHelpers can call optimistically
  // A local write must re-sync feeds in the tab that made it. The server
  // broadcasts occurrence CRUD with socket.to(userRoom()) — the sender is
  // EXCLUDED and gets a timestamp-only ack — so the three CRUD call sites
  // above are echo handlers that never fire in the originating window (the
  // other three are full_state, grid_updated and the local filter cascade).
  // Ticking a task's Completed left it out of the
  // `Completed` feed until a reload. Same shape as the 2026-08-07 (2)
  // NavigationOp fix, which reached CommitHelpers.updateGrid for the same reason.
  operationsBridge.scheduleFeedSync = (opts) => scheduleFeedSync(300, opts || {});
  operationsBridge.fireOperations = fireOperationsOptimistic;
  operationsBridge.fireOperationsBatch = fireOperationsBatch;
  operationsBridge.updateLocalOcc = (occ) => { if (occ?.id) setLocalOcc(occ.id, occ); };
  operationsBridge.markDerivedOcc = _markOpEmitted;
  operationsBridge.removeLocalOcc = (occurrenceId) => { dropLocalOcc(occurrenceId); };
  operationsBridge.getLocalOcc = (occurrenceId) => localOccsById[occurrenceId] || null;
  // Any occurrence by id: the overlay, else the store (getLocalOcc is the overlay alone — the stale-write checks read it
  // as "touched here", so it must not start answering for every row).
  operationsBridge.findOcc = (occurrenceId) => (occurrenceId
    ? localOccsById[occurrenceId] || (stateRef.current?.occurrences || []).find((o) => o?.id === occurrenceId) || null
    : null);
  // Which occurrences LIST this child, and where. An upload's placement is
  // written before the server has the file's row, so the server drops it as an
  // unknown child; artifactUpload re-links it here once the upload lands.
  operationsBridge.getParentsListing = (childId) => {
    const out = [];
    for (const o of stateRef.current?.occurrences || []) {
      const i = Array.isArray(o?.occurrences) ? o.occurrences.indexOf(childId) : -1;
      if (i !== -1) out.push({ parentId: o.id, index: i });
    }
    return out;
  };
  // Read-only access to the current modules map. Used by
  // CommitHelpers.createOccurrence's auto-bind to look up the source module
  // without forcing every caller to thread state through. No mirror cache
  // for modules (unlike `localOccsById`) — modules change rarely, so reading
  // directly off the latest snapshot is fine.
  operationsBridge.getLocalMod = (moduleId) => {
    if (!moduleId) return null;
    const s = stateRef.current;
    // `modulesById` is a derived lookup built by `createLookupsFromState` —
    // it's NOT on the raw redux state. Scan `state.modules` (the array of
    // truth) for the id; small enough that the linear scan is fine for the
    // once-per-drop auto-bind path.
    const mods = s?.modules;
    if (!Array.isArray(mods)) return null;
    return mods.find(m => m?.id === moduleId) || null;
  };
  // Read-only snapshot for filter-value stamping on create. Same reason
  // `getLocalMod` exists: a create path deep inside CommitHelpers has to be able
  // to answer "what date does this parent impose?" without every call site
  // threading state through. `localOccsById` is the live overlay, so the
  // effective-filter walk sees writes that have not round-tripped yet.
  operationsBridge.getFilterContext = () => ({
    state: stateRef.current || null,
    occurrencesById: localOccsById,
  });
  operationsBridge.getLinkedOccs = (linkedGroupId, excludeId) => {
    if (!linkedGroupId) return [];
    const out = [];
    for (const o of Object.values(localOccsById)) {
      if (o?.linkedGroupId === linkedGroupId && o.id !== excludeId) out.push(o);
    }
    return out;
  };
  // Compute the ancestor chain for an occurrence: returns { ids, labels }
  // closest-first. Powers ancestor-scoped triggers (ancestorLabel:"Daily Goals")
  // on onAdd/onDelete/onMove — the executor's matchAncestorScope reads
  // `transaction._ancestorIds`/`_ancestorLabels` to gate match. Walks via
  // each occurrence's `occurrences[]` reverse map (with parentId fallback) so
  // page/panel parents (which usually have no parentId) are still seen.
  // ── BOTH MAPS ARE CACHED; THIS WALKS <=20 ANCESTORS ───────────────────────
  // This used to rebuild a full module map (6,557 entries on poms grid) AND a
  // parent-by-child map from the whole local overlay on EVERY CALL — to walk at
  // most 20 links. It is called once per `occurrence_updated`, ~80 times for one
  // `Completed` toggle, so the module map alone was ~524k iterations. A CPU
  // profile put `getAncestorChain` at **440ms** of the toggle, which is what
  // sent me here; `_cachedModulesById` was already sitting in this same closure.
  //
  // Modules are keyed on the ARRAY identity (the reducer swaps it on a write).
  // The overlay is fingerprinted the same way the occurrence merge above is, and
  // for the same reason: its ~20 mutation sites all assign a NEW object, so
  // comparing key list + value identity catches every write without hooking
  // them and hoping none is missed.
  let _acModsFrom = null, _acModsById = null;
  let _acParentVersion = -1, _acParentMap = null;
  operationsBridge.getAncestorChain = (occId) => {
    const ids = [];
    const labels = [];
    if (!occId) return { ids, labels };

    const mods = stateRef.current?.modules;
    if (mods !== _acModsFrom) {
      _acModsById = {};
      if (Array.isArray(mods)) for (const m of mods) if (m?.id) _acModsById[m.id] = m;
      _acModsFrom = mods;
    }
    const modById = _acModsById;

    // Same question as the merge cache — "has the local overlay changed?" — and
    // it used to be answered a second way here, by walking all 21,207 keys and
    // comparing each value identity ON EVERY CALL. This runs once per
    // `occurrence_updated`, ~80 times for one `Completed` toggle, so that was
    // ~1.7M comparisons per toggle spent deciding whether to rebuild. The
    // overlay's write counter answers it in one integer compare, and having ONE
    // answer to the question is the point: two of them is how the 2026-08-25 (9)
    // fix ended up applied to one of the three places that needed it.
    // buildParentMap, not a hand-rolled reverse map: that one let the LAST lister
    // of a child win, so a row in the Schedule's Todo — which the day page lists
    // too — walked Todo -> day-page column -> Day Page and never reached the
    // Schedule, and every "in Schedule" onAdd/onMove/onDelete missed it
    // (2026-10-05: `Stamp Date & Time Slot` never ran for an add to today's Todo).
    // The trigger scope is "under X through ANY parent", the same union the
    // executor's `_ancestors` uses (dragHitTesting.allAncestorsOf).
    if (_acParentVersion !== _occOverlay.structVersion) {
      _acParentMap = buildParentMap(localOccsById);
      _acParentVersion = _occOverlay.structVersion;
    }
    const self = localOccsById[occId];
    if (!self) return { ids, labels };
    for (const id of [occId, ...allAncestorsOf(occId, localOccsById, _acParentMap)]) {
      const o = localOccsById[id];
      if (!o) continue;
      ids.push(id);
      const label = modById[o.moduleId]?.label;
      if (label) labels.push(label);
    }
    return { ids, labels };
  };
  // Scheduler path: apply a single pipeline effect (UPDATE_ITEM_FIELD,
  // CREATE_ITEM, NOTIFY, etc.) without going through runMatchingOperations.
  // Used by useScheduler for hour+ scheduled ops that fire on cadence
  // without an event trigger. Sub-hour scheduled ops skip persistent
  // effects entirely (display-only rule enforced at the caller).
  operationsBridge.applyEffect = (effect) => {
    if (!effect) return;
    const stateNow = stateRef?.current || {};
    applyOperationEffect(effect, stateNow);
  };



  // Pipeline IMPORT_HTML / IMPORT_MARKDOWN bridge. Emits the existing
  // `import_text` socket event (server/socketHandlers/import.js) and
  // returns a Promise that resolves with `{ rootOccurrenceId, stats }`
  // when the matching `import_text_result` acks. The server broadcasts
  // module_created + occurrence_created for every minted entity in the
  // same flow, which the existing store handlers absorb — pipeline
  // callers only need the root id to chain MOVE_OCCURRENCE / UPDATE
  // steps against the imported subtree.
  operationsBridge.importText = ({ content, format = "auto", parentId = null, title = "Imported", htmlOpts = {}, timeoutMs = 60000, shape = "magic", embed = false, dedupe = false } = {}) => {
    return new Promise((resolve, reject) => {
      if (!content) { reject(new Error("IMPORT: content required")); return; }
      const stateNow = stateRef?.current || {};
      const gridId = stateNow.gridId || stateNow.grid?._id;
      if (!gridId) { reject(new Error("IMPORT: no active gridId")); return; }
      if (typeof socket?.emit !== "function") { reject(new Error("IMPORT: socket unavailable")); return; }
      const requestId = (crypto?.randomUUID?.() || `imp-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      const timer = setTimeout(() => {
        socket.off?.("import_text_result", onResult);
        reject(new Error("IMPORT timed out"));
      }, Math.min(120000, Math.max(1000, Number(timeoutMs) || 60000)));
      const onResult = (resp) => {
        if (!resp || resp.requestId !== requestId) return;
        clearTimeout(timer);
        socket.off?.("import_text_result", onResult);
        if (resp.ok) {
          resolve({ rootOccurrenceId: resp.rootOccurrenceId, stats: resp.stats || {}, detectedFormat: resp.detectedFormat || format });
        } else {
          reject(new Error(`IMPORT failed: ${resp.error || "unknown error"}`));
        }
      };
      socket.on("import_text_result", onResult);
      socket.emit("import_text", {
        content, format, gridId, parentId, title, htmlOpts, requestId, shape, embed, dedupe,
      });
    });
  };

  // On transaction_created: fire operations + toast notification
  function onTransactionCreated({ transaction } = {}) {
    if (!transaction) return;
    // Guard against typeless transactions — historically `type` wasn't on the
    // server's Transaction schema so it was dropped on save, then `undefined`
    // matched onLoad triggers (undefined == null) and every tracker UPDATE
    // looped back into another transaction_created echo.
    if (!transaction.type) return;
    // A SnapshotOp is an UNDO RECORD, not a domain event — it carries no
    // trigger semantics, so firing operations for it would run the whole
    // matcher (~70 ops) against a type nothing matches, and the toast
    // machinery below is O(grid) per transaction (it rebuilds modulesById,
    // occurrencesById and a full parent reverse map). Since every write now
    // produces one, that work would run on every keystroke-debounced doc save.
    // A user gesture's snapshot still becomes (or updates) its notification
    // pill below — that is the change history now — at O(docs) cost.
    // A transaction for another grid (every write is broadcast to all of the
    // user's tabs) never becomes a pill here.
    const _curGridId = stateRef.current?.gridId || stateRef.current?.grid?._id || null;
    const _sameGrid = !transaction.gridId || !_curGridId || String(transaction.gridId) === String(_curGridId);
    if (transaction.type === "SnapshotOp") {
      // The undo record of a USER gesture ties that gesture's pill to the
      // transaction Undo would take back. Derived writes (ops, scheduler, feed
      // sync) carry no actionId and never get an undoable pill.
      if (_sameGrid && transaction.actionId && !transaction.meta?.derived) {
        upsertGesturePill({
          actionId: transaction.actionId,
          gridId: transaction.gridId,
          transactionId: transaction.id,
          fallbackLabel: describeSnapshotTransaction(transaction, {
            occurrencesById: byIdCached(stateRef.current?.occurrences),
            modulesById: byIdCached(stateRef.current?.modules),
          }),
          touchedIds: (transaction.docs || []).map(d => d?.id).filter(Boolean),
        });
      }
      return;
    }

    // ── A MeasureOp TRANSACTION MUST NOT RE-FIRE OPERATIONS ───────────────
    // A MeasureOp transaction is the RECORD of a field write. The write itself
    // already fired operations through `occurrence_updated` above, which builds
    // the compound `{ fields: { [fid]: value } }` transaction and is guarded by
    // `optimisticFiredSet` so a local write fires exactly once.
    //
    // Firing again from the echo is not merely redundant, it is INERT: a
    // field-scoped trigger matches on `transaction.fields[targetId]`
    // (matchSubjectFilter, subjectType "field"), and a transaction record has
    // `operations[].measure`, no `fields` map at all. So the matcher walks
    // every operation on the grid and can match none of them.
    //
    // Measured on poms grid: ONE `Completed` toggle produces 51 MeasureOp
    // transactions, and `window.__renderTally()` reported **90 sweeps of
    // runMatchingOperations totalling 3551ms** for that click — against a
    // longest task of ~3.4s. Only 2 of those sweeps logged `[op-timing]`,
    // i.e. only 2 did any work; the rest spun the matcher over ~70 operations
    // for a shape that cannot match.
    //
    // Remote changes are unaffected: another window's field write reaches this
    // client as `occurrence_updated` too, which fires the correctly-shaped
    // MeasureOp. Every other transaction type still fires as before.
    if (transaction.type !== "MeasureOp") fireOperations(transaction.type, transaction);

    // ── Toast lookups: LAZY, and O(1) where they used to be O(grid) ───────
    // This block used to run UNCONDITIONALLY on every transaction, before it
    // knew whether a toast would even be shown — building fieldsById,
    // modulesById, a FULL SPREAD of occurrencesById and a parent reverse map.
    //
    // Measured on poms grid, 2026-08-25: ONE `Completed` toggle produces
    // **51 MeasureOp transactions** (26 outbound writes -> 127 inbound frames),
    // so that was ~51 x (6,557 module iterations + a **21,000-key object
    // allocation** + a 21,000-occurrence reverse-map walk) — millions of
    // operations and 51 large short-lived objects of GC churn, per click.
    //
    // The handler's own SnapshotOp early-return above already says this work
    // is too expensive to do per transaction; MeasureOps simply went straight
    // through it. Nothing below changes what a toast SAYS — only when the
    // lookups are built.
    const state = stateRef.current || {};
    // Keyed on the identity of the array it came from: the reducer swaps these
    // arrays on every write, so array identity IS the version — the same trick
    // helpers/previewSubtreeIndex.js uses.
    const fieldsById = () => byIdCached(state.fields);
    const modulesById = () => byIdCached(state.modules);
    // The merged map was only ever used for single-id lookups, so it does not
    // need to exist. Local (optimistic) rows win, exactly as the old spread
    // `{ ...state.occurrencesById, ...localOccsById }` made them win.
    const occById = (id) => (id ? (localOccsById?.[id] ?? state.occurrencesById?.[id] ?? null) : null);

    // Resolve a human-readable name for any occurrence id by walking
    // occurrence → module.label. Falls back to the occurrence's own label if
    // the module isn't loaded yet, or to a short id tail if neither is.
    const nameForOcc = (id) => {
      if (!id) return "";
      const occ = occById(id);
      if (!occ) return id.slice(0, 6);
      return modulesById()[occ.moduleId]?.label || occ.label || id.slice(0, 6);
    };
    const nameForModule = (id) => {
      if (!id) return "";
      return modulesById()[id]?.label || id.slice(0, 6);
    };

    // The parent reverse map exists ONLY for `chainForOcc`, which is called
    // from the toast branches — so it is built at most once per transaction,
    // and only when a toast is actually being written.
    let _parentByChild = null;
    const parentOf = (id) => {
      if (!_parentByChild) {
        _parentByChild = {};
        for (const occ of Object.values(state.occurrencesById || {})) {
          for (const childId of occ?.occurrences || []) _parentByChild[childId] = occ.id;
        }
        for (const occ of Object.values(localOccsById || {})) {
          for (const childId of occ?.occurrences || []) _parentByChild[childId] = occ.id;
        }
      }
      return _parentByChild[id];
    };
    // Returns "Page › Container" (or whatever non-grid ancestors exist)
    // for an occurrence id, omitting the occurrence itself. Stops at the
    // first ancestor whose module has role:"page" so the chain stays short
    // and meaningful. Returns "" when no chain can be built.
    const chainForOcc = (id) => {
      if (!id) return "";
      const labels = [];
      let cur = parentOf(id) || occById(id)?.parentId;
      const seen = new Set();
      let depth = 0;
      while (cur && !seen.has(cur) && depth++ < 8) {
        seen.add(cur);
        const occ = occById(cur);
        if (!occ) break;
        const mod = modulesById()[occ.moduleId];
        const label = occurrenceDisplayLabel(occ, mod);
        if (label) labels.unshift(label);
        // Stop after we've passed the page level so we don't surface the
        // panel/grid scaffolding.
        if (mod?.role === "page") break;
        cur = parentOf(cur) || occ.parentId;
      }
      return labels.join(" › ");
    };

    const ops = transaction.operations || [];
    if (transaction.type === "MeasureOp" && ops.length > 0) {
      const op = ops[0];
      const m = op?.measure || {};
      const field = fieldsById()[m.fieldId];
      const fieldName = field?.name || "Field";
      const prev = m.previousValue;
      const next = m.value;
      // Skip the chip when nothing actually changed — the executor still
      // fires MeasureOp on every write (used by trigger plumbing) so we'd
      // otherwise stack a "Field: 1 → 1" chip on every idempotent write.
      // Value-aware compare: primitives via String, objects/arrays via JSON.
      // The old `String(prev) === String(next)` collapsed EVERY object value to
      // "[object Object]" — so occurrence pickers, multi-selects, and the mood
      // wheel (all object/array-valued) read as "unchanged" and never notified,
      // even though amounts (primitive) did. That was the "other inputs don't
      // send notifications" bug.
      const isObj = (v) => v != null && typeof v === "object";
      const sameValue = (isObj(prev) || isObj(next))
        ? (() => { try { return JSON.stringify(prev ?? null) === JSON.stringify(next ?? null); } catch { return false; } })()
        : String(prev ?? "") === String(next ?? "");
      if (!sameValue) {
        const occName = nameForOcc(m.occurrenceId) || nameForModule(m.instanceId);
        const chain = chainForOcc(m.occurrenceId);
        // Readable description: primitive transitions show "prev → next";
        // object/array values (no useful inline form) show a count or "updated".
        const fmtVal = (v) => {
          if (v == null) return "";
          if (Array.isArray(v)) return `${v.length} item${v.length === 1 ? "" : "s"}`;
          if (typeof v === "object") return "updated";
          return String(v);
        };
        const desc = (!isObj(prev) && !isObj(next) && prev != null)
          ? `${fmtVal(prev)} → ${fmtVal(next)}`
          : fmtVal(next);
        const head = chain ? `${chain} · ${occName}` : occName;
        const label = head
          ? `${head} · ${fieldName}: ${desc}`
          : `${fieldName}: ${desc}`;
        const gestureId = transaction.meta?.actionId;
        if (!_sameGrid) { /* another grid's write */ }
        else if (gestureId) {
          // Part of a user gesture: fold into that gesture's ONE pill.
          upsertGesturePill({ actionId: gestureId, gridId: transaction.gridId, label, bump: 1, touchedIds: [m.occurrenceId].filter(Boolean) });
        } else {
          // An operation's own write: information, never undoable.
          pushTxNotification({ kind: "info", label });
        }
      }
    } else if (transaction.type === "OccurrenceListOp" && ops.length > 0) {
      const op = ops[0];
      const ol = op?.occurrence_list || {};
      const what = nameForOcc(ol.occurrenceId) || nameForModule(ol.instanceId) || "item";
      const chainFrom = chainForOcc(ol.from?.containerId);
      const chainTo = chainForOcc(ol.to?.containerId);
      const fromName = [chainFrom, nameForOcc(ol.from?.containerId)].filter(Boolean).join(" › ");
      const toName = [chainTo, nameForOcc(ol.to?.containerId)].filter(Boolean).join(" › ");
      let label;
      switch (ol.action) {
        case "copy":
          label = toName ? `Copied "${what}" to ${toName}` : `Copied "${what}"`;
          break;
        case "add":
          label = toName ? `Added "${what}" to ${toName}` : `Added "${what}"`;
          break;
        case "remove":
          label = fromName ? `Removed "${what}" from ${fromName}` : `Removed "${what}"`;
          break;
        case "move":
        default:
          if (fromName && toName) label = `Moved "${what}": ${fromName} → ${toName}`;
          else if (toName) label = `Moved "${what}" to ${toName}`;
          else label = `Moved "${what}"`;
      }
      pushTxNotification({ kind: "success", label });
    } else if (transaction.type === "EntityOp" && ops.length > 0) {
      const op = ops[0];
      const e = op?.entity || {};
      const verbMap = { create: "Created", update: "Updated", delete: "Deleted" };
      const verb = verbMap[e.action] || "Changed";
      const type = e.entityType || "entity";
      const name =
        e.data?.label ||
        e.data?.name ||
        e.previousData?.label ||
        e.previousData?.name ||
        nameForModule(e.entityId) ||
        nameForOcc(e.entityId) ||
        "(unnamed)";
      const chain = chainForOcc(e.entityId);
      const head = chain ? `${chain} · ${name}` : name;
      pushTxNotification({ kind: "success", label: `${verb} ${type}: ${head}` });
    } else if (transaction.type === "DocEditOp" && ops.length > 0) {
      const op = ops[0];
      const occId = op?.doc_edit?.occurrenceId;
      const occName = nameForOcc(occId);
      const chain = chainForOcc(occId);
      const head = [chain, occName].filter(Boolean).join(" › ");
      pushTxNotification({ kind: "success", label: head ? `Edited "${head}"` : "Doc edited" });
    }
  }
  socket.on("transaction_created", onTransactionCreated);

  // On trigger_operation: external webhook fired a specific operation
  function onTriggerOperation({ operationId, transactionType, transaction } = {}) {
    if (!operationId) return;
    const state = stateRef.current || {};
    const op = (state.operations || []).find(o => o.id === operationId);
    if (!op) return;
    const fieldsById = {};
    for (const f of state.fields || []) fieldsById[f.id] = f;
    const updates = executeOperation(op, transactionType || "WebhookOp", transaction || {}, { state, fieldsById });
    if (updates.length > 0) dispatch(setComputedValuesAction(updates));
  }
  socket.on("trigger_operation", onTriggerOperation);

  // ── /api/v1/operations/:id/run bridge ────────────────────────────
  // Server holds the HTTP response open and emits `run_op_for_api` to
  // the user's room. First connected client (this one) runs the op,
  // collects effects + final $vars, and emits `api_op_result` back so
  // the server can resolve the awaiting Promise.
  //
  // CALL_API actions inside the op happen here in the browser — for
  // dev / same-origin endpoints this is fine. Phase 3 will move
  // CALL_API to the server-side executor (CORS + secrets).
  function onRunOpForApi({ requestId, operationId, vars = {}, dryRun = false } = {}) {
    const startedAt = Date.now();
    const state = stateRef.current || {};
    const op = (state.operations || []).find(o => o.id === operationId);
    if (!op) {
      if (requestId) safeEmit(socket, "api_op_result", {
        requestId, ok: false,
        error: { code: "not_found", message: "Operation not found in client state" },
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    const fieldsById = {};
    for (const f of state.fields || []) fieldsById[f.id] = f;
    const occurrencesById = {};
    for (const o of state.occurrences || []) occurrencesById[o.id] = o;
    const modulesById = {};
    for (const m of state.modules || []) modulesById[m.id] = m;
    const operationsById = {};
    for (const o of state.operations || []) operationsById[o.id] = o;

    // Synthetic transaction matching docs/api-plan.md §1.3:
    //   { type: "ApiCallOp", apiRequestId, ...vars }
    // so trigger predicates can route on it.
    const transaction = {
      type: "ApiCallOp",
      apiRequestId: requestId,
      ...vars,
    };

    // The pipeline can suspend (CALL_API / GET_USER_INPUT) and resume
    // asynchronously. _onPipelineDone fires once with the FULL effects
    // array — that's when we emit `api_op_result`.
    let alreadyEmitted = false;
    const emit = (effects, error = null) => {
      if (alreadyEmitted || !requestId) return;
      alreadyEmitted = true;
      const finalVars = {};
      for (const eff of effects || []) {
        if (eff && eff._effect === "SHOW_VALUE" && eff.name) {
          finalVars[eff.name] = eff.value;
        }
      }
      if (!dryRun) {
        // Apply any effects not already applied via the suspend resume
        // path's operationsBridge.applyEffect. Idempotent enough — the
        // server-side handlers tolerate same-shape repeats.
        for (const eff of effects || []) {
          if (eff && eff._effect && !eff._suspend) applyOperationEffect(eff);
        }
      }
      safeEmit(socket, "api_op_result", {
        requestId,
        ok: !error,
        vars: finalVars,
        effects: effects || [],
        log: [],
        durationMs: Date.now() - startedAt,
        ...(error ? { error } : {}),
      });
    };

    try {
      const ctx = {
        state, fieldsById, occurrencesById, modulesById, operationsById,
        _onPipelineDone: (allEffects) => emit(allEffects, null),
      };
      executePipeline(op, ctx, transaction, vars);
    } catch (err) {
      emit([], { code: "execution_error", message: String(err?.message || err) });
    }
  }
  socket.on("run_op_for_api", onRunOpForApi);

  // ======================================================
  // SERVER ERRORS / MISC
  // ======================================================
  function onServerError(msg) {
    console.warn("[socket] server_error:", msg);

    if (typeof msg === "string" && msg.toLowerCase().includes("grid not found")) {
      localStorage.removeItem("moduli-gridId");
      socket.emit("request_full_state");
    } else {
      toast.error(typeof msg === "string" ? msg : "Server error", { duration: 4000 });
    }
  }
  socket.on("server_error", onServerError);

  // ======================================================
  // TEMPLATE LIFECYCLE — server emits these on completion of clone/apply/save-over.
  // Surface as toasts so the user gets confirmation that the bulk-clone burst
  // actually persisted (per server CLAUDE.md the burst is racy without the
  // deferred bulk_clone_subtree handler, so explicit confirmation matters).
  // The cloned modules/occurrences themselves arrive via the normal
  // module_created/occurrence_created stream, so no state hydration here.
  // ======================================================
  function onTemplateCreated({ name } = {}) {
    toast.success(name ? `Saved template "${name}"` : "Template saved", { duration: 2500 });
  }
  function onTemplateApplied({ newOccurrenceIds } = {}) {
    const n = Array.isArray(newOccurrenceIds) ? newOccurrenceIds.length : 0;
    toast.success(n ? `Applied template (${n} item${n === 1 ? "" : "s"})` : "Template applied", { duration: 2500 });
  }
  function onTemplateSavedOver({ name } = {}) {
    toast.success(name ? `Updated template "${name}"` : "Template updated", { duration: 2500 });
  }
  socket.on("template_created", onTemplateCreated);
  socket.on("template_applied", onTemplateApplied);
  socket.on("template_saved_over", onTemplateSavedOver);

  // ======================================================
  // SCHEDULE INTERVAL — fires "ScheduleOp" every minute
  // ======================================================
  const scheduleInterval = setInterval(() => {
    fireOperations("ScheduleOp", { timestamp: new Date().toISOString() });
  }, 60000);

  // ======================================================
  // BROADCASTCHANNEL — preview iframes request state from main app
  // Runs in the iframe context: sends REQUEST_STATE, hydrates immediately
  // when the main window responds (avoids waiting for socket round-trip)
  // ======================================================
  let bc = null;
  const isInIframe = (() => { try { return window !== window.parent; } catch (_) { return true; } })();
  if (isInIframe && "BroadcastChannel" in window) {
    bc = new BroadcastChannel("moduli-preview");
    bc.onmessage = (e) => {
      if (e.data?.type === "PREVIEW_STATE") {
        onFullState(e.data.payload);
        bc.close();
        bc = null;
      }
    };
    bc.postMessage({ type: "REQUEST_STATE" });
  }

  // ======================================================
  // CLEANUP (important with HMR)
  // ======================================================
  return () => {
    for (const t of _debounceTimers.values()) clearTimeout(t);
    unbound = true;
    clearTimeout(_snapSaveTimer);
    operationsBridge.fireOperations = null;
    operationsBridge.fireOperationsBatch = null;
    operationsBridge.updateLocalOcc = null;
    operationsBridge.markDerivedOcc = null;
    if (_feedSyncTimer) { clearTimeout(_feedSyncTimer); _feedSyncTimer = null; }
    socket.off("feed_leader", onFeedLeader);
    socket.off("connect", onSocketConnectFeed);
    if (typeof window !== "undefined") window.removeEventListener("focus", onFeedClaimEvent);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onFeedClaimEvent);
    operationsBridge.removeLocalOcc = null;
    operationsBridge.getLocalOcc = null;
    operationsBridge.findOcc = null;
    operationsBridge.getParentsListing = null;
    operationsBridge.getLocalMod = null;
    operationsBridge.getLinkedOccs = null;
    operationsBridge.getAncestorChain = null;
    operationsBridge.applyEffect = null;
    operationsBridge.importText = null;
    setActionCloseHook(null);
    operationsBridge.beginDropBatch = null;
    operationsBridge.endDropBatch = null;
    // Drain anything still held before tearing the bridge down, or a drag that
    // was in flight when the socket unbound loses its operation work silently.
    try { drainFires(_interactionHold.end(), { label: "unbind" }); } catch { /* teardown */ }
    operationsBridge.beginInteraction = null;
    operationsBridge.endInteraction = null;
    _dropBatchFires = null;
    clearInterval(scheduleInterval);
    if (bc) { bc.close(); bc = null; }
    socket.off("full_state", onFullState);
    socket.off("full_state_rest", onFullStateRestAcked);
    socket.off("priority_state", onPriorityState);
    socket.off("textmaps_loaded", onTextmapsLoaded);
    socket.off("sync_state", onSyncState);
    socket.off("undo_applied", onUndoApplied);

    socket.off("module_created", onModuleCreated);
    socket.off("module_updated", onModuleUpdated);
    socket.off("module_deleted", onModuleDeleted);

    socket.off("occurrence_created", onOccurrenceCreated);
    socket.off("occurrence_updated", onOccurrenceUpdated);
    socket.off("occurrence_stale", onOccurrenceStale);
    socket.off("occurrence_persisted", onOccurrencePersisted);
    socket.off("occurrence_field_conflict", onOccurrenceFieldConflict);
    socket.off("occurrence_deleted", onOccurrenceDeleted);
    socket.off("cross_grid_moved", onCrossGridMoved);

    socket.off("field_created", onFieldCreated);
    socket.off("field_updated", onFieldUpdated);
    socket.off("field_deleted", onFieldDeleted);

    socket.off("grid_updated", onGridUpdated);
    socket.off("grid_deleted", onGridDeleted);
    socket.off("grid_created", onGridCreated);

    socket.off("folder_created", onFolderCreated);
    socket.off("folder_updated", onFolderUpdated);
    socket.off("folder_deleted", onFolderDeleted);
    socket.off("view_created", onViewCreated);
    socket.off("view_updated", onViewUpdated);
    socket.off("view_deleted", onViewDeleted);
    socket.off("manifest_created", onManifestCreated);
    socket.off("manifest_updated", onManifestUpdated);
    socket.off("manifest_deleted", onManifestDeleted);
    socket.off("operation_created", onOperationCreated);
    socket.off("operation_updated", onOperationUpdated);
    socket.off("operation_deleted", onOperationDeleted);

    socket.off("auth_success", onAuthSuccess);
    socket.off("auth_error", onAuthError);
    socket.off("connect_error", onConnectError);

    socket.off("server_error", onServerError);
    socket.off("transaction_created", onTransactionCreated);
    socket.off("trigger_operation", onTriggerOperation);
    socket.off("template_created", onTemplateCreated);
    socket.off("template_applied", onTemplateApplied);
    socket.off("template_saved_over", onTemplateSavedOver);

    for (const { name, onCreated, onUpdated, onDeleted } of genericHandlers) {
      socket.off(`${name}_created`, onCreated);
      socket.off(`${name}_updated`, onUpdated);
      socket.off(`${name}_deleted`, onDeleted);
    }
  };
}