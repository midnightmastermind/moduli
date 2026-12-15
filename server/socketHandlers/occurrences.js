// socketHandlers/occurrences.js — update_occurrence + break_link + request_textmap
import { bumpChangedFieldTimestamps } from "../utils/fieldTimestamps.js";
import { setMaxListeners } from "node:events";
import { withoutMongoId } from "../utils/mongoId.js";
import { partitionChildRefs, resolveChildRefs } from "../utils/childRefGuard.js";
import Occurrence from "../models/Occurrence.js";
import Module from "../models/Module.js";
import { refusedDuplicateCreates, refusedByStoredSiblings } from "../utils/duplicateSignature.js";
import Transaction from "../models/Transaction.js";
import { nanoid } from "nanoid";
import { compressTextmap, decompressTextmap } from "../utils/textmapCompression.js";
import { textmapDigest } from "../utils/textmapDigest.js";
import { recordDoc } from "../utils/txRecorder.js";
import { occWriteQueue } from "../utils/occWriteQueue.js";

// One row's writes run in arrival order (utils/serialByKey explains the race).
// Module-level, so every socket of a user shares it.


/**
 * A stale write may ADD children, never DROP them.
 *
 * Pure decision half, exported so the rule can be tested without a socket —
 * the same split `applySetFilterEffect` uses. Returns the array to store.
 *
 * @param {string[]} incoming        the array the client sent
 * @param {string[]} prev            the array currently stored
 * @param {number}   basisMs         the client's `expectedUpdatedAt`, ms (NaN if absent)
 * @param {number}   prevMs          the stored `updatedAt`, ms (NaN if absent)
 * @param {(id:string)=>boolean} isKnown  does this occurrence still exist
 */
export function mergeStaleChildArray(incoming, prev, basisMs, prevMs, isKnown) {
  if (!Array.isArray(incoming) || !Array.isArray(prev) || !prev.length) return incoming;
  // Only act on a write that can be PROVEN stale. A missing basis is not
  // evidence of staleness, and treating it as such would silently disable every
  // legitimate removal from a path that does not send one.
  const stale = Number.isFinite(basisMs) && Number.isFinite(prevMs) && prevMs > basisMs;
  if (!stale) return incoming;

  const sent = new Set(incoming);
  // PREV ORDER FIRST: on a day column the array IS the running order, so
  // appending the survivors would leave the schedule rotated (0137 repaired
  // exactly that once already).
  const merged = [];
  for (const cid of prev) if (sent.has(cid) || isKnown(cid)) merged.push(cid);
  for (const cid of incoming) if (!merged.includes(cid)) merged.push(cid);
  return merged;
}

/**
 * A child list written against a KNOWN BASE: apply exactly the removals and
 * additions the client made (base → next) to what is stored NOW (prev).
 *
 * WHY. A parent's `occurrences[]` is written whole, from the client's copy. Any
 * child added since that copy was taken — a day column another tab or an op
 * minted, the Schedule's today on 2026-09-26 — was simply absent from the
 * array and the write erased it: the column stayed in Mongo, named the page as
 * its parent, and rendered nowhere (user: "they get unlinked often"). The stale
 * check above only catches a write whose `expectedUpdatedAt` is provably old,
 * and the client advances its own `updatedAt` optimistically, so a stale ARRAY
 * routinely arrives with a current-looking basis.
 *
 * With the base, "not in my copy" and "I removed it" are finally different
 * things: only ids the client KNEW and dropped are removed. Ids it never knew
 * are kept, in their stored order; the client's order wins for everything else.
 */
export function mergeChildListWithBase(prev, base, next) {
  if (!Array.isArray(next) || !Array.isArray(base) || !Array.isArray(prev)) return next;
  const nextSet = new Set(next);
  const removed = new Set(base.filter((id) => !nextSet.has(id)));
  const out = [...next];
  for (let i = 0; i < prev.length; i++) {
    const id = prev[i];
    if (nextSet.has(id) || removed.has(id) || out.includes(id)) continue;
    // Place it after every stored sibling that came before it and survived,
    // so an item the writer reordered cannot land after it.
    let at = 0;
    for (let j = 0; j < i; j++) {
      const k = out.indexOf(prev[j]);
      if (k !== -1 && k + 1 > at) at = k + 1;
    }
    out.splice(at, 0, id);
  }
  return out;
}

/**
 * Is a text save built on text the server no longer has?
 *
 * `basis` is the fingerprint of the server text the client's editor was built
 * on (utils/textmapDigest). The save is refused when the stored text has moved
 * on since — a migration, another tab, an op — unless the incoming text already
 * IS the stored text. `inFlight` is the fingerprint of a text write from this
 * row that was accepted but has not reached the cache yet: a save built on it is
 * the same editor's next keystroke, not a conflict. Deliberately NOT waived for
 * a single open tab — a migration is not a tab (2026-10-01).
 */
export function textSaveIsStale({ basis, incoming, stored, inFlight }) {
  if (!basis) return false;                 // no claim made: the old rules apply
  if (basis === stored) return false;
  if (incoming && incoming === stored) return false;
  if (inFlight && basis === inFlight) return false;
  return true;
}

/** Does a doc carry anything but empty lines? */
export function textmapHasContent(textmap) {
  let doc = textmap;
  if (typeof doc === "string") { try { doc = decompressTextmap(doc); } catch { return true; } }
  if (!doc || typeof doc !== "object") return false;
  const walk = (n) => {
    if (!n || typeof n !== "object") return false;
    if (n.type === "text") return !!(n.text && n.text.trim());
    if (n.type && n.type !== "doc" && n.type !== "paragraph" && n.type !== "hardBreak") return true;
    return (n.content || []).some(walk);
  };
  return walk(doc);
}

/**
 * Should a text save on one copy-linked row be written onto a sibling?
 *
 * CPS Class, 2026-11: the copies an operation made (the Schedule slot copy, a feed copy) carried no body, and saving
 * one fanned its EMPTY text onto the original, wiping the meeting notes. So: a sibling that is empty always takes the
 * text; a sibling holding text is never overwritten with nothing; and when the editor says what text it was built on
 * (`basis`), a sibling holding something else is left alone — the writer never saw it.
 */
export function textmapFansTo({ incoming, sibling, basis }) {
  if (!textmapHasContent(sibling)) return true;
  if (!textmapHasContent(incoming)) return false;
  if (!basis) return true;
  let sib = sibling;
  if (typeof sib === "string") { try { sib = decompressTextmap(sib); } catch { return false; } }
  return textmapDigest(sib) === basis;
}

export function registerOccurrenceHandlers(socket, {
  io, ensureUserCache, userCacheReady, loadUserIntoCache,
  userRoom,
}) {
  const userId = socket.userId;
  const getUc = async () => {
    const gId = socket.data.activeGridId;
    if (!userCacheReady(userId, gId)) await loadUserIntoCache(userId, gId);
    return ensureUserCache(userId, gId);
  };

  // Cancel in-flight Mongo round-trips when the socket disconnects.
  // Without this an `update_occurrence` upsert can hold a connection
  // pool slot for 30–75s on Atlas Serverless, blocking the next
  // socket's `request_full_state`. Mongoose 9 honors `signal` on
  // every query/write — `.abort()` immediately rejects the await.
  let disconnected = false;
  const abortController = new AbortController();
  // One signal is shared across every Mongoose query for this socket's
  // lifetime (so a single disconnect cancels all in-flight round-trips).
  // A write burst legitimately attaches many concurrent 'abort' listeners,
  // which trips Node's default-10 leak heuristic (MaxListenersExceededWarning).
  // These aren't a leak — they clear when each query settles — so set to 0
  // (unlimited per Node docs) instead of an arbitrary ceiling.
  setMaxListeners(0, abortController.signal);
  socket.on("disconnect", () => {
    disconnected = true;
    abortController.abort();
  });

  const handleUpdateOccurrence = async (payload = {}) => {
    // `occurrence` is REASSIGNED below (the field-conflict path rewrites the
    // patch to drop conflicted fields), so it cannot be a const — as a const it
    // threw `TypeError: Assignment to constant variable` and the whole write was
    // dropped, silently, every time two writes raced on the same field. Found in
    // the prod pm2 log 2026-08-07, firing repeatedly.
    const { expectedUpdatedAt, expectedFieldUpdatedAt, occurrencesBase } = payload;
    let { occurrence } = payload;
    try {
      if (!userId) return;
      let uc = await getUc();
      const id = occurrence?.id;
      if (!id) return;

      // ── A ROW KEEPS ITS OWN GRID ─────────────────────────────────────────
      // Every row change is broadcast to ALL of a user's tabs, whatever grid
      // they are on (2026-09-22 (5)), so a tab on grid B holds some of grid A's
      // rows and its operations can write them. This handler resolved `prev`
      // from the ACTIVE grid's cache, missed, and fell back to
      // `socket.data.activeGridId` — re-stamping the row with grid B's id, which
      // made it VANISH from grid A. Found 2026-09-24: switching to test grid 2
      // ran the load-time date ops there, and poms grid's Schedule and Trackers
      // pages disappeared from poms (their `filterOverride` date was rewritten
      // with test grid 2's id stamped on).
      //
      // So a row the active cache does not hold is looked up in the DATABASE,
      // and when it belongs to another grid the write is done against THAT
      // grid: its cache if warm (so its next load is right), or none at all —
      // never the active grid's cache, which is how the row leaked into it.
      let foreignGridId = null;
      // Neither the cache nor Mongo holds this id: the upsert below would CREATE it.
      let isInsert = false;
      if (!uc.occurrencesById[id]) {
        const stored = await Occurrence.findOne({ id, userId }).lean().catch(() => null);
        isInsert = !stored;
        if (stored?.gridId && stored.gridId !== socket.data.activeGridId) {
          foreignGridId = stored.gridId;
          uc = userCacheReady(userId, foreignGridId)
            ? ensureUserCache(userId, foreignGridId)
            : { occurrencesById: {}, modulesById: {} };   // cold: write Mongo only
        }
        // ── A CACHE MISS IS HYDRATED FROM MONGO BEFORE THE MERGE ────────────
        // Found 2026-09-30: tomorrow's day column reached every client as
        // `{ id, meta, occurrences, textmap, updatedAt }` — no moduleId, no
        // parent, no date — so after a reload the Day Page showed only today.
        // Mongo held the complete row. This handler merged the write onto
        // `prev = {}` because the cache did not hold the row, and cached THAT;
        // Mongo stayed whole only because its update is a `$set`. Starting the
        // merge from the stored row (shaped exactly as loadUserIntoCache shapes
        // it) keeps the cache a copy of the database, whatever emptied it.
        if (stored && !uc.occurrencesById[id]) {
          const bare = withoutMongoId(stored);
          uc.occurrencesById[id] = stored.textmap ? { ...bare, id, textmap: decompressTextmap(stored.textmap) } : { ...bare, id };
        }
      }

      // ── AN UPDATE THAT OVERTAKES ITS OWN QUEUED CREATE WAITS FOR IT ──────
      // create_occurrence is QUEUED (crud.js drains it in batches); this handler is not. So a column's
      // follow-up write (its children, its textmap) can arrive before the create of the same row has
      // run, find the row nowhere and upsert a partial, module-less row. Found 2026-10-12 on the
      // rebuild grid: a refused duplicate's follow-up stayed a SHELL (11 in one morning), and today's
      // real day column had its partial save re-stamped into the warm cache — whole in Mongo, served
      // without a moduleId, so the Day Page drew nothing and every load rebuilt (and was refused).
      // Waiting for this socket's queue lets the create cache the full row (we merge onto it) or be
      // refused (the guard below drops us). Only an id this socket has queued waits; capped.
      if (isInsert && socket.data?.pendingCreateIds?.has?.(id) && socket.data.createQueue) {
        await Promise.race([socket.data.createQueue, new Promise((r) => setTimeout(r, 15000))]);
        if (uc.occurrencesById[id]) isInsert = false;
        else {
          const stored2 = await Occurrence.findOne({ id, userId }).lean().catch(() => null);
          if (stored2) {
            isInsert = false;
            const bare = withoutMongoId(stored2);
            uc.occurrencesById[id] = stored2.textmap ? { ...bare, id, textmap: decompressTextmap(stored2.textmap) } : { ...bare, id };
          }
        }
      }

      // ── A ROW THIS SOCKET'S create_batch REFUSED IS NOT CREATED HERE ─────
      // A refused duplicate's follow-up writes (its children, its textmap) carry
      // no signature, so the insert guard below cannot see them — and this
      // handler upserts, so each one minted a module-less, unlisted shell
      // (54 on the rebuild grid in one morning, 2026-10-07).
      if (isInsert && socket.data?.refusedCreateIds?.has?.(id)) {
        console.log("🟣 update_occurrence DROPPED (create was refused)", id);
        socket.emit("occurrence_deleted", { occurrenceId: id });
        return;
      }

      const prev = uc.occurrencesById[id] || {};

      let acceptedTextDigest = null;
      // ── A TEXT SAVE BUILT ON OLD TEXT IS REFUSED ──────────────────────────
      // See textSaveIsStale. Checked before any await, so the in-flight mark
      // below is set in the order the saves arrived.
      if (payload.textmapBasis && occurrence.textmap !== undefined && prev.textmap !== undefined) {
        if (!uc._textInFlight) uc._textInFlight = {};
        const incomingDigest = textmapDigest(occurrence.textmap);
        if (textSaveIsStale({
          basis: payload.textmapBasis,
          incoming: incomingDigest,
          stored: textmapDigest(decompressTextmap(prev.textmap)),
          inFlight: uc._textInFlight[id],
        })) {
          console.log("🟠 update_occurrence REFUSED stale text", id);
          socket.emit("occurrence_stale", { occurrence: { ...prev, id }, attempted: { id }, reason: "textmap" });
          return;
        }
        uc._textInFlight[id] = acceptedTextDigest = incomingDigest;
      }
      // Snapshot the prior state for undo BEFORE anything mutates it. This one
      // handler carries field edits AND textmap edits, which is what makes doc
      // history work at all — nothing else records textmaps.
      const undoBefore = uc.occurrencesById[id] ? { ...prev } : null;

      // Track the LAST socket to successfully write each occurrence. A stale
      // baseline only signals a real conflict when a DIFFERENT client landed
      // the newer write. The common false positive: one client makes several
      // writes to the SAME occurrence in one tick (e.g. a date switch writes
      // the page's filterOverride, then an op it triggered writes that same
      // page's meta/fields) — the later writes carry a baseline from before
      // the persist ack round-tripped, so they look "stale" against the write
      // this very client just made. That's self-succession, not a collision.
      if (!uc._lastWriterByOcc) uc._lastWriterByOcc = {};
      const lastWriterSocketId = uc._lastWriterByOcc[id];
      // If THIS socket is the only one in the user's room, there's literally
      // no other window/tab/device to conflict with — the whole conflict-
      // detection machinery is pure overhead with no benefit. Treat every
      // write as self-succession so the cheap + medium tier checks are
      // bypassed. A second socket joining the room later will start triggering
      // the real checks again; until then, single-window users pay nothing
      // for multi-window sync they aren't using.
      const userSockets = io.sockets.adapter.rooms.get(userRoom(userId));
      const isSoloSocket = !userSockets || userSockets.size <= 1;
      const isSelfSuccession = isSoloSocket
        || (lastWriterSocketId != null && lastWriterSocketId === socket.id);
      // Mark ourselves as the last writer SYNCHRONOUSLY (before any await).
      // Two writes from the same socket queued in the same tick (e.g. a
      // filterOverride write + the op-fired meta write it triggers) both
      // run their handler bodies before either's persist awaits resolve;
      // setting the marker post-persist (which is what we used to do) left
      // a race window where the second handler read `lastWriterSocketId`
      // BEFORE the first handler wrote it, so isSelfSuccession came back
      // false and the stale guard rejected the second write as a false
      // positive cross-window collision. Setting it here closes that race.
      uc._lastWriterByOcc[id] = socket.id;

      // ── #26 medium-tier conflict resolution: per-field auto-merge ──
      // When the client sends `expectedFieldUpdatedAt: { [fieldId]: ts }`
      // alongside a `fields` patch, compare each field's incoming write
      // against the cached `fieldUpdatedAt` map. Fields whose stored
      // timestamp is newer than what the client expected are CONFLICTS
      // (some other window edited the same field). Fields the client
      // doesn't claim a baseline for AND fields whose baselines match
      // are accepted. Conflicting fields are stripped from the patch
      // and reported back via `occurrence_field_conflict` so the user
      // can decide; everything else auto-merges atomically.
      //
      // This is the "different-field auto-merge" case the cheap tier
      // couldn't handle: two windows each editing distinct fields no
      // longer trample each other (cheap tier rejected the second
      // writer wholesale).
      const incomingFields = occurrence?.fields && typeof occurrence.fields === "object" ? occurrence.fields : null;
      const prevFieldTs = (prev.fieldUpdatedAt && typeof prev.fieldUpdatedAt === "object") ? prev.fieldUpdatedAt : {};
      const conflictedFields = {};
      if (incomingFields && expectedFieldUpdatedAt && typeof expectedFieldUpdatedAt === "object") {
        const filteredFields = {};
        for (const [fid, fval] of Object.entries(incomingFields)) {
          const storedTs = Number(prevFieldTs[fid]) || 0;
          const expectedTs = Number(expectedFieldUpdatedAt[fid]) || 0;
          if (storedTs > expectedTs && !isSelfSuccession) {
            // Same-field collision — keep server's value; report to client.
            conflictedFields[fid] = { mine: fval, theirs: prev.fields?.[fid] ?? null, storedTs, expectedTs };
          } else {
            filteredFields[fid] = fval;
          }
        }
        if (Object.keys(conflictedFields).length > 0) {
          // Tell the originator which fields didn't land + the server's
          // current values for them. Don't touch the bulk patch path
          // for non-conflict fields; they still flow through below.
          socket.emit("occurrence_field_conflict", {
            occurrenceId: id,
            conflicts: conflictedFields,
            occurrence: prev,
          });
        }
        // Rewrite the patch so only non-conflict fields are applied.
        // If every incoming field conflicted AND the rest of the
        // payload is empty, short-circuit — nothing to write.
        occurrence = { ...occurrence, fields: filteredFields };
        const restKeys = Object.keys(occurrence).filter(k => k !== "id" && k !== "fields" && k !== "userId" && k !== "gridId");
        if (Object.keys(filteredFields).length === 0 && restKeys.length === 0) return;
      }

      // ── Stale-write check (#26 cheapest-level conflict resolution) ──
      // When the client sends `expectedUpdatedAt`, compare against the
      // cached `updatedAt`. If the server's stored copy is newer than
      // what the client last saw, REJECT — another window already
      // landed a more recent edit. Emit `occurrence_stale` back to the
      // originator with the current state so it can re-sync + toast.
      // Skip when client didn't send expectedUpdatedAt (legacy path /
      // optimistic-only writes / op-driven internal updates). The
      // medium-tier field-level check above is preferred when both
      // hints are sent; this outer-doc check still catches non-fields
      // collisions (textmap, parentId, occurrences[], etc.).
      if (expectedUpdatedAt != null && prev.updatedAt && !expectedFieldUpdatedAt) {
        const prevMs = new Date(prev.updatedAt).getTime();
        const expectedMs = new Date(expectedUpdatedAt).getTime();
        if (Number.isFinite(prevMs) && Number.isFinite(expectedMs) && prevMs > expectedMs && !isSelfSuccession) {
          // Stale write — a DIFFERENT client has a newer copy. Send the
          // current state back so the originator's UI re-syncs. Don't
          // broadcast anything else (other windows already have it).
          socket.emit("occurrence_stale", { occurrence: prev, attempted: occurrence });
          return;
        }
      }

      // Store occurrence in cache — keep decompressed textmap so full_state can serve it
      const { textmap, ...occWithoutTextmap } = occurrence;
      // gridId fallback chain: client payload → cached prev → active socket grid.
      // Without this the MeasureOp Transaction below threw `gridId required` on
      // partial-shape updates from FieldRenderer, the outer catch bailed out, and
      // the field change never persisted (looked like "nothing is being saved").
      // An EXISTING row's grid wins over anything the payload or the socket says
      // (see "A ROW KEEPS ITS OWN GRID" above); only a brand-new row takes one.
      const txGridId = foreignGridId || prev.gridId || occurrence.gridId || socket.data.activeGridId;
      // `withoutMongoId` on BOTH sides: `next` becomes the update payload, and a
      // `_id` in it is `$set` on an immutable path. The cache is stripped at load
      // now, but a tab opened before that shipped still holds `_id` from its
      // `full_state` and echoes it back on every write — which the loader fix
      // cannot reach. See utils/mongoId.js.
      let next = { ...withoutMongoId(prev), ...withoutMongoId(occWithoutTextmap), id, userId, ...(txGridId ? { gridId: txGridId } : {}) };
      // Bump fieldUpdatedAt for every field we actually accepted into
      // this write so the next collision check sees the latest stamps.
      // Only fields whose value/flow CHANGED — a field edit sends the whole map
      // (utils/fieldTimestamps explains what bumping the rest broke).
      if (occurrence.fields && Object.keys(occurrence.fields).length > 0) {
        next.fieldUpdatedAt = bumpChangedFieldTimestamps(prev.fields, prev.fieldUpdatedAt, occurrence.fields, Date.now());
      }
      if (textmap !== undefined) next.textmap = textmap; // keep raw (decompressed) textmap in cache

      // ── Reject child ids that name no occurrence ───────────────────────────
      // A parent's occurrences[] is a list of REAL children. A client can send a
      // stale one — it holds whatever the last full_state gave it, and a write
      // echoes the whole array back — so a single bad array becomes permanent
      // and self-restoring: sweep the database and the next client write puts it
      // straight back (observed 2026-07-29, 42 refs that survived four repairs).
      //
      // The server is the only place that can settle this, because it is the
      // only party that knows what exists. Keep an id when the occurrence is
      // known, or when it is the one being created RIGHT NOW (create emits its
      // parent link before the child row lands, and the create handler does its
      // own atomic $push afterwards).
      // ── A STALE WRITE MAY ADD CHILDREN, NEVER DROP THEM ───────────────────
      // The clobber this exists to stop, observed twice (2026-08-13, 2026-08-17):
      // a client holds the array `full_state` gave it, something else adds a
      // child, and the client's next write echoes its pre-add copy back. The row
      // is not deleted — it is alive, still naming this parent in its own
      // `parentId`, and invisible, because a parent renders `occurrences[]`. On
      // 2026-08-17 that cost a whole day's schedule: the column was built, 52
      // children and all, and the page's array was overwritten three
      // MILLISECONDS later by a copy taken before the build.
      //
      // WHY THE EXISTING STALE CHECK DID NOT CATCH IT: it is waived for
      // SELF-SUCCESSION (the same socket writing twice in a row), and that
      // waiver is correct for what it was built for — a page's own filter write
      // followed by an op's meta write on the same row would otherwise report a
      // false conflict (2026-05-26). But self-succession is EXACTLY the shape of
      // this clobber: the client's second write carries its pre-build array.
      //
      // SO THE ARRAY GETS ITS OWN RULE, narrower than rejecting the write: when
      // the basis is provably older than what is stored, the incoming array is
      // treated as ADDITIVE. Anything it drops that still exists is put back.
      //
      // AN INTENTIONAL UNLINK IS UNTOUCHED, which is what makes this safe:
      // `REMOVE_CHILD` and the drag paths go through `CommitHelpers`, which
      // sends a CURRENT `expectedUpdatedAt`, so their writes never enter this
      // branch and remove exactly what they meant to. A guard keyed on the
      // child's `parentId` instead would have blocked them outright — those
      // children are usually multi-parented and an unlink deliberately leaves
      // `parentId` alone.
      //
      // PREV ORDER IS PRESERVED rather than appending the survivors, because on
      // a day column the array IS the running order and appending would leave
      // the schedule rotated (repaired once already, 0137).
      //
      // KNOWN GAP, stated rather than papered over: a write that sends NO
      // `expectedUpdatedAt` cannot be shown to be stale, so it keeps today's
      // replace-verbatim behaviour. Every in-app path sends one.
      // A write that says what it started from is merged against that — the
      // precise rule. Without a base, the stale-basis rule below still applies.
      if (Array.isArray(occurrencesBase) && Array.isArray(next.occurrences) && Array.isArray(prev.occurrences)) {
        const merged = mergeChildListWithBase(prev.occurrences, occurrencesBase, next.occurrences);
        const kept = merged.length - next.occurrences.length;
        if (kept > 0) console.log(`🛡  update_occurrence ${id}: kept ${kept} child(ren) this write never knew about`);
        next.occurrences = merged;
      } else if (Array.isArray(next.occurrences) && Array.isArray(prev.occurrences) && prev.occurrences.length) {
        const merged = mergeStaleChildArray(
          next.occurrences,
          prev.occurrences,
          expectedUpdatedAt ? new Date(expectedUpdatedAt).getTime() : NaN,
          prev.updatedAt ? new Date(prev.updatedAt).getTime() : NaN,
          (cid) => !!uc.occurrencesById?.[cid],
        );
        const restored = merged.length - next.occurrences.length;
        if (restored > 0) {
          console.log(`🛡  update_occurrence ${id}: stale array would have dropped ${restored} live child(ren) — kept`);
        }
        next.occurrences = merged;
      }

      // ── ABSENCE FROM THE CACHE IS A QUESTION, NOT AN ANSWER ──────────────
      // This guard used to drop any id the warm cache did not hold. The caches
      // are keyed by (userId, gridId), so a write landing while `activeGridId`
      // is not yet this grid is checked against SOMEONE ELSE'S cache and every
      // id looks unknown. On 2026-08-23 that dropped a live day column off the
      // Schedule page — `dropped 1 unknown child id(s)`, the id being a column
      // built half an hour earlier with 49 slots — and the day's schedule
      // vanished from the screen while sitting intact in Mongo. The log even
      // recorded the cache it trusted: `GRID CACHE READY: null — Occurrences: 42`.
      //
      // The mirror of the 2026-08-04 phantom, where an id IN the cache but not
      // in Mongo laundered a fake child into persistence. Same misplaced trust,
      // opposite direction.
      //
      // So anything the cache cannot vouch for is now checked against the
      // DATABASE before it is dropped. Dangling refs are rare, so the query runs
      // on the exception path only.
      if (Array.isArray(next.occurrences) && next.occurrences.length) {
        const inCache = (cid) => !!uc.occurrencesById?.[cid];
        const { verify } = partitionChildRefs(next.occurrences, id, inCache);
        let existsInDb = () => false;
        if (verify.length) {
          const found = await Occurrence.find({ id: { $in: verify } }).select({ id: 1 }).lean();
          const live = new Set(found.map((d) => d.id));
          existsInDb = (cid) => live.has(cid);
          const rescued = verify.filter(existsInDb);
          if (rescued.length) {
            console.log(`🛟  update_occurrence ${id}: cache did not know ${rescued.length} child(ren) — the DATABASE does; kept`);
          }
        }
        const kept = resolveChildRefs(next.occurrences, id, inCache, existsInDb);
        if (kept.length !== next.occurrences.length) {
          const dropped = next.occurrences.length - kept.length;
          console.log(`🧹 update_occurrence ${id}: dropped ${dropped} unknown child id(s)`);
          next.occurrences = kept;
        }
      }

      // ── A ROW THE USER TOUCHED SAYS SO ────────────────────────────────
      //
      // User, 2026-09-09: *"i just dont want it to delete anything i edit"*.
      //
      // The schedule teardown removes a day column with nothing under it, and
      // no FIELD-LEVEL rule can express "anything I edited" — measured over 40
      // day columns, every candidate either dropped real edits (ops PREFILL
      // Meal/Mood/macros, so excluding op-written fields loses the user's own
      // picks) or spared the app's own writing (`Daily Question` alone kept 30
      // of 40). The same fields are written by both sides.
      //
      // The WRITE PATH is the one place that knows which is which, and it
      // already does: `txRecorder` marks a write `derived` on exactly
      // `!actionId` — that is how undo tells a user's step from an op's. A
      // write carrying `__actionId` came from a gesture; `safeEmit` stamps it
      // inside a `withAction` scope and `runDerived` suppresses it for the
      // app's own writes.
      //
      // So the fact is recorded where it is KNOWN, once, instead of being
      // inferred later from values that cannot carry it. Stamped only when
      // absent, so a row is not rewritten on every later edit.
      if (payload?.__actionId && !next.meta?.userTouched) {
        next.meta = { ...(next.meta || {}), userTouched: true };
      }

      // ── AN UPSERT THAT CREATES IS A CREATE ─────────────────────────────────
      // Found 2026-09-30: today's day page got a SECOND column. The build's
      // create_batch for it WAS refused as a duplicate signature — but its
      // follow-up writes to that column (the layout textmap, the template
      // stamp) arrived here FIRST, and this handler upserts, so the row was
      // written through the one door with no duplicate check. A write that
      // would insert a row declaring a unique signature gets the same refusal
      // create_batch applies, and is dropped whole when refused.
      if (isInsert && next.identitySignature && next.parentId && next.meta?.signatureUnique) {
        const one = [{ occurrence: next }];
        const refused = refusedDuplicateCreates(one, uc.occurrencesById, { modulesById: uc.modulesById });
        if (!refused.size) {
          try {
            const stored = await refusedByStoredSiblings(one, { gridId: txGridId || socket.data.activeGridId, Occurrence, Module });
            for (const r of stored) refused.add(r);
          } catch (e) { console.warn("update_occurrence: stored-sibling check skipped —", e?.message); }
        }
        if (refused.has(id)) {
          console.log("🟣 update_occurrence REFUSED insert (duplicate signature)", id, next.identitySignature);
          const msg = { occurrenceId: id };
          socket.emit("occurrence_deleted", msg);
          socket.to(userRoom(userId)).emit("occurrence_deleted", msg);
          return;
        }
      }

      // ── A ROW CACHED UNDER US IS REBASED ONTO, NEVER OVERWRITTEN ─────────
      // Found 2026-10-07: a fresh load served today's day column as
      // `{ id, occurrences, textmap, updatedAt }` while Mongo held the whole
      // row. The build's create_batch and this write (the column's children +
      // textmap) overlapped: this handler found the row nowhere (prev = {}),
      // awaited the child-id check above, create_batch cached the full row
      // meanwhile — and `next`, built from the empty prev, replaced it. Mongo
      // stayed whole because its write is a $set. With no Date and no signature
      // in what clients were sent, `Day Page: Build` rebuilt the column on every
      // load and each refused rebuild left a module-less shell. Writes to one id
      // through THIS handler are already serialized (serialByKey); this covers a
      // different handler landing during our awaits.
      const cachedNow = uc.occurrencesById[id];
      if (cachedNow && cachedNow !== prev) {
        const rebased = { ...cachedNow };
        for (const k of Object.keys(next)) if (k !== "meta" && next[k] !== prev[k]) rebased[k] = next[k];
        // A write without meta must not replace the cached meta with the bare
        // `{ userTouched }` stamped above onto an empty prev.
        if (occurrence.meta !== undefined) rebased.meta = next.meta;
        else if (next.meta?.userTouched && !cachedNow.meta?.userTouched) rebased.meta = { ...(cachedNow.meta || {}), userTouched: true };
        next = rebased;
      }

      uc.occurrencesById[id] = next;
      // Only OUR mark: a later save from the same editor may already hold the slot.
      if (acceptedTextDigest && uc._textInFlight?.[id] === acceptedTextDigest) delete uc._textInFlight[id];

      // Compress textmap before persisting to DB. Computed BEFORE the undo
      // snapshot so the snapshot can reuse it — gzip dominates snapshot cost,
      // and compressing the same bytes for both the DB write and the snapshot
      // was doubling it on every doc edit.
      const compressedTextmap = textmap !== undefined ? compressTextmap(textmap) : undefined;
      const dbDoc = compressedTextmap !== undefined
        ? { ...next, textmap: compressedTextmap }
        : next;

      // Undo snapshot. `__actionId` groups this write with the user action that
      // caused it, so a drop and its ~40 tracker writes are ONE undo step.
      try {
        recordDoc({
          userId, gridId: txGridId || socket.data.activeGridId,
          actionId: payload?.__actionId || null,
          model: "occurrence", id, before: undoBefore, after: next,
          compressedTextmap,
          broadcast: (txJson) => {
            socket.emit("transaction_created", { transaction: txJson });
            socket.to(userRoom(userId)).emit("transaction_created", { transaction: txJson });
          },
        });
      } catch (recErr) {
        console.error("update_occurrence undo-record failed (continuing):", recErr?.message || recErr);
      }

      // Create MeasureOp transaction when fields change. Isolate from the
      // persistence path: a transaction-write failure (e.g. validation, race)
      // must not roll back the occurrence write — the user's edit takes
      // priority over the audit trail.
      if (occurrence.fields && Object.keys(occurrence.fields).length > 0 && txGridId) {
        const ops = [];
        for (const [fieldId, fieldValue] of Object.entries(occurrence.fields)) {
          const prevFieldVal = prev.fields?.[fieldId];
          const newVal = fieldValue?.value ?? fieldValue;
          const oldVal = prevFieldVal?.value ?? prevFieldVal;
          const flow = fieldValue?.flow || "in";
          ops.push({ type: "measure", measure: { occurrenceId: id, fieldId, value: newVal, previousValue: oldVal, flow } });
        }
        if (ops.length > 0) {
          try {
            const tx = new Transaction({
              id: nanoid(12), userId, gridId: txGridId,
              type: "MeasureOp", timestamp: new Date(),
              operations: ops, state: "applied",
              // The gesture this write belongs to, so the notification stack can
              // fold it into that gesture's ONE pill (2026-09-25). In `meta`, NOT
              // the top-level `actionId`: txRecorder merges snapshots into any
              // applied transaction carrying that actionId, whatever its type.
              meta: { actionId: payload?.__actionId || null },
            });
            await tx.save();
            const txJson = tx.toJSON();
            socket.emit("transaction_created", { transaction: txJson });
            socket.to(userRoom(userId)).emit("transaction_created", { transaction: txJson });
          } catch (txErr) {
            console.error("update_occurrence transaction save failed (continuing with persist):", txErr?.message || txErr);
          }
        }
      }

      let savedDoc;
      try {
        // `{ returnDocument: "after", upsert: true }` returns the doc AFTER the write so
        // we can re-stamp `updatedAt` into the cache for next-write stale
        // checks (#26). `signal` aborts the round-trip if the socket
        // disconnects mid-write — frees the Atlas pool slot for the
        // next socket immediately.
        savedDoc = await Occurrence.findOneAndUpdate(
          { id, userId },
          dbDoc,
          { upsert: true, returnDocument: "after", signal: abortController.signal }
        );
      } catch (upsertErr) {
        if (disconnected && (upsertErr?.name === "AbortError" || /aborted/i.test(upsertErr?.message || ""))) return;
        // E11000: a concurrent create/update with this id already inserted before
        // our upsert filter could match. Fall back to id-only $set so we still
        // persist the change. Without this, the parent.occurrences[] $push later
        // never runs and the slot ends up orphaned (visible only after reload).
        if (upsertErr.code === 11000) {
          savedDoc = await Occurrence.findOneAndUpdate(
            { id },
            { $set: dbDoc },
            { returnDocument: "after", signal: abortController.signal }
          );
        } else {
          throw upsertErr;
        }
      }
      // Stamp the fresh updatedAt into the cache so subsequent stale
      // checks compare against the actual DB write timestamp.
      if (savedDoc?.updatedAt) {
        next.updatedAt = savedDoc.updatedAt;
        uc.occurrencesById[id] = next;
      }
      // (last-writer marker was set synchronously above, before any await,
      // so concurrent handlers from this socket see it without a race.)

      // A user's own edit to a freshly imported textblock is kept as a correction the import clean-up learns
      // from (services/importCorrections). Not awaited, and it cannot throw into this write.
      if (payload?.__actionId && textmap !== undefined) {
        import("../services/importCorrections.js")
          .then(({ recordCorrection }) => recordCorrection({ occurrence: next, prevTextmap: prev.textmap, nextTextmap: textmap,
            uc, userId, gridId: txGridId || socket.data.activeGridId }))
          .catch(() => {});
      }

      // Broadcast includes textmap so other windows get it. Include
      // updatedAt so receivers can keep their local copies in sync for
      // future stale-write checks.
      const broadcastOcc = textmap !== undefined ? { ...next, textmap } : next;
      // `derived`: written by an operation (no gesture id — the same test txRecorder uses for undo). The tab that
      // wrote it already ran every operation it triggers, so the other tabs apply it without running them again
      // (client bindSocketToStore.onOccurrenceUpdated). A first-of-day build sends ~290 of these (2026-12-15).
      socket.to(userRoom(userId)).emit("occurrence_updated", { occurrence: broadcastOcc, derived: !payload?.__actionId });

      // Targeted ack to the ORIGINATOR with just the fresh timestamps.
      // The originator already applied its write optimistically — it does
      // NOT need the full broadcast payload (which would fire MeasureOp
      // dedup paths needlessly). It DOES need the new `updatedAt` so its
      // next stale-write check (`expectedUpdatedAt` in CommitHelpers.
      // updateOccurrence) compares against the actual DB timestamp.
      // Without this ack the originator's cache keeps a stale updatedAt
      // forever — every subsequent write on the same occurrence trips the
      // stale guard, server emits `occurrence_stale`, client toasts
      // "another window had a newer edit" even when no other window
      // exists.
      if (next.updatedAt) {
        socket.emit("occurrence_persisted", {
          id,
          updatedAt: next.updatedAt,
          ...(next.fieldUpdatedAt ? { fieldUpdatedAt: next.fieldUpdatedAt } : {}),
        });
      }

      // Propagate to copy-linked occurrences: a copy-link group shares every
      // field and value, Date included. Until 2026-10-27 Date and Time Slot were
      // held back, because Schedule slot and Todo copies carried a Date and a
      // shared one hid them on every other day; those dates are cleared (0445)
      // and slots take their day from the day column above them.
      if (next.linkedGroupId) {
        const linkedOccs = Object.values(uc.occurrencesById || {}).filter(
          o => o.linkedGroupId === next.linkedGroupId && o.id !== id
        );
        // A copy-link group shares EVERY field and value (user, 2026-10-27). Slots and
        // the Todo carry no Date of their own — the day column above them does.
        const fanFields = occurrence.fields;
        for (const linked of linkedOccs) {
          const patch = {};
          if (fanFields && Object.keys(fanFields).length > 0) {
            patch.fields = { ...(linked.fields || {}), ...fanFields };
          }
          if (textmap !== undefined && textmapFansTo({ incoming: textmap, sibling: linked.textmap, basis: payload.textmapBasis })) {
            patch.textmap = textmap;
          }
          // The NAME is shared too (user, 2026-10-28: renaming a copy left the original on the old name). A row with
          // no name of its own (null) follows its module, so clearing it clears the group's.
          if (Object.prototype.hasOwnProperty.call(occurrence, "label") && (linked.label || null) !== (occurrence.label || null)) {
            patch.label = occurrence.label ?? null;
          }
          if (Object.keys(patch).length === 0) continue;
          const updatedLinked = { ...linked, ...patch };
          const { textmap: linkedTextmap, ...linkedWithoutTextmap } = updatedLinked;
          // Keep decompressed textmap in cache
          uc.occurrencesById[linked.id] = linkedTextmap !== undefined
            ? { ...linkedWithoutTextmap, textmap: linkedTextmap }
            : linkedWithoutTextmap;
          const linkedDbDoc = linkedTextmap !== undefined
            ? { ...linkedWithoutTextmap, textmap: compressTextmap(linkedTextmap) }
            : linkedWithoutTextmap;
          try {
            await Occurrence.findOneAndUpdate(
              { id: linked.id, userId },
              linkedDbDoc,
              { upsert: true, signal: abortController.signal }
            );
          } catch (upsertErr) {
            if (disconnected && (upsertErr?.name === "AbortError" || /aborted/i.test(upsertErr?.message || ""))) return;
            if (upsertErr.code === 11000) {
              await Occurrence.findOneAndUpdate(
                { id: linked.id },
                { $set: linkedDbDoc },
                { signal: abortController.signal }
              );
            } else {
              throw upsertErr;
            }
          }
          if (disconnected) return;
          // UNDO SEES THE WHOLE FAN-OUT, not just the row you edited. The
          // snapshot for this write named ONE doc, so undoing a change to a
          // copy-linked row put the SOURCE back and left every copy carrying
          // the new value — measured 2026-09-22: `src true->false`, the 7:00am
          // copy stayed `true`. Recorded under the SAME `__actionId` as the
          // source write, so one press reverts the group together. Recorded
          // AFTER the write lands, or a failed upsert would leave a snapshot
          // claiming a value the database never held.
          try {
            recordDoc({
              userId, gridId: txGridId || socket.data.activeGridId,
              actionId: payload?.__actionId || null,
              model: "occurrence", id: linked.id,
              before: linked, after: updatedLinked,
              compressedTextmap,
              broadcast: (txJson) => {
                socket.emit("transaction_created", { transaction: txJson });
                socket.to(userRoom(userId)).emit("transaction_created", { transaction: txJson });
              },
            });
          } catch (recErr) {
            console.error("fan-out undo-record failed (continuing):", recErr?.message || recErr);
          }
          socket.to(userRoom(userId)).emit("occurrence_updated", { occurrence: updatedLinked });
          socket.emit("occurrence_updated", { occurrence: updatedLinked });
        }
      }
    } catch (err) {
      if (disconnected && (err?.name === "AbortError" || err?.name === "MongoServerSelectionError" || /aborted/i.test(err?.message || ""))) {
        return; // expected: disconnect aborted in-flight write
      }
      console.error("update_occurrence error:", err);
      socket.emit("server_error", "Failed to update occurrence");
    }
  };
  socket.on("update_occurrence", (payload = {}) =>
    occWriteQueue(`${userId}:${payload?.occurrence?.id}`, () => handleUpdateOccurrence(payload)));

  // Lazy textmap fetch — client requests textmaps for specific occurrence IDs
  // (e.g. when a doc container comes into view for the first time)
  socket.on("request_textmap", async ({ occurrenceIds } = {}) => {
    try {
      if (!userId || !Array.isArray(occurrenceIds) || occurrenceIds.length === 0) return;
      const docs = await Occurrence.find({ id: { $in: occurrenceIds }, userId })
        .select("id textmap").lean();
      const result = docs
        .filter(o => o.textmap)
        .map(o => ({ id: o.id, textmap: decompressTextmap(o.textmap) }));
      if (result.length > 0) socket.emit("textmaps_loaded", result);
    } catch (err) {
      console.error("request_textmap error:", err);
    }
  });

  socket.on("break_link", async (payload = {}) => {
    const { occurrenceId } = payload;
    try {
      if (!userId || !occurrenceId) return;
      const uc = await getUc();
      const occ = await Occurrence.findOne({ id: occurrenceId, userId });
      if (!occ) return socket.emit("server_error", "Occurrence not found");
      // Snapshot BEFORE the null — this handler recorded nothing at all, so
      // Ctrl+Z after a Break Link skipped past it to the previous action.
      // Measured on prod 2026-09-22: it undid the copy-link drag that created
      // the row and DELETED it. Breaking a link is destructive and silent,
      // which is exactly the gesture you want back.
      const undoBefore = occ.toObject();
      occ.linkedGroupId = null;
      await occ.save();
      const undoAfter = occ.toObject();
      try {
        recordDoc({
          userId, gridId: undoAfter.gridId || socket.data.activeGridId,
          actionId: payload?.__actionId || null,
          model: "occurrence", id: occurrenceId,
          before: undoBefore, after: undoAfter, label: "Broke link",
          broadcast: (txJson) => {
            socket.emit("transaction_created", { transaction: txJson });
            socket.to(userRoom(userId)).emit("transaction_created", { transaction: txJson });
          },
        });
      } catch (recErr) {
        console.error("break_link undo-record failed (continuing):", recErr?.message || recErr);
      }
      const occObj = occ.toObject();
      if (occObj.textmap) occObj.textmap = decompressTextmap(occObj.textmap);
      uc.occurrencesById[occurrenceId] = { ...uc.occurrencesById[occurrenceId], ...occObj, id: occurrenceId };
      io.to(userRoom(userId)).emit("occurrence_updated", { occurrence: occObj });
    } catch (err) {
      console.error("break_link error:", err);
      socket.emit("server_error", "Failed to break link");
    }
  });
}
