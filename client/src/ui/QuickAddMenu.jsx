// ui/QuickAddMenu.jsx
// The "+" add-occurrence menu mounted on panel / container / page headers and
// the between-item insert-gaps. ONE unified screen (no drill level):
//   • a search bar that filters the EXISTING modules of this role
//   • a matches dropdown DIRECTLY UNDER the search (only while a query is typed —
//     so the menu isn't cluttered by every existing occurrence at rest)
//   • big module-type tiles that CREATE a new occurrence of that type instantly
//   • template chips (when the host has matching saved templates)
// Module-type icons come from helpers/moduleIcons.js so the tiles read the same
// as the CategoryPathPicker / value picker. Portal-rendered to avoid layout push.

import { useState, useMemo, useRef, useEffect, useLayoutEffect, useCallback } from "react";
import MenuSurface from "./MenuSurface.jsx";
import { KIND_TILE } from "../helpers/kindTiles.js";
import { Plus, ChevronLeft, Check, Search } from "lucide-react";
import { useGridActionsSelector } from "../GridActionsContext";
import { templatesByKind, templateLabelOf } from "../helpers/templateHelpers";
import { commitApplyTemplate } from "../helpers/CommitHelpers";
import { getModuleTypeBadge } from "../helpers/moduleIcons";
import { openImagePicker } from "./ImagePickerMenu";
import { useProviderSearch } from "../hooks/useProviderSearch.js";
import { placesOfModules } from "../helpers/modulePlaces.js";
import { convertLinkToPage } from "../helpers/linkToPage.js";
import { wikipediaUrlOf, pageTitleOf, buildWikipediaImport } from "../helpers/wikipediaPage.js";
import { toast } from "../state/notificationStore";

import { siblingFieldBindings, splitDisplayInput, typeableFields, toInitialFields } from "../helpers/siblingFieldBindings.js";
import Field from "./Field.jsx";
import FieldPickerPanel from "./FieldPickerPanel.jsx";
import { presetsOf, presetFromPick, withPreset, withoutPreset, applyPreset, orderPresets, writePresets } from "../helpers/fieldPresets";
import { resolveOptions } from "../helpers/optionsResolver";
import { clickedInsidePortalLayer } from "../helpers/outsideClick";
// Anchor-relative menu placement. Opens below the anchor; flips above when the
// menu would overflow the viewport bottom (phone + on-screen keyboard). Pure —
// unit-tested in __tests__/quickAddMenu.test.js.
export function menuPosition(rect, vw, vh, { width = 260, height = 360 } = {}) {
  const left = Math.max(0, Math.min(rect.left, vw - width - 8));
  let top = rect.bottom + 2;
  if (top + height > vh) top = Math.max(4, rect.top - 2 - height);
  return { top, left };
}

// Per-kind tile copy lives in helpers/kindTiles.js — a plain module, so a page
// outside the app shell (the share placement window) can read the same labels
// without importing this menu and everything it pulls in.
export { KIND_TILE } from "../helpers/kindTiles.js";

// A TILE IS NAMED FOR WHAT IT CREATES, wherever the menu was opened from.
//
// This used to be scoped to `targetRole === "instance"`, on the reasoning that a
// container's menu is the only one where containers and pages sit side by side
// and therefore the only one that NEEDS disambiguating. True of the menu, false
// of the person: they learn one palette, not one per surface. Measured on prod
// 2026-09-23 — the same four tiles, three different wordings:
//
//   from a CONTAINER   Board container · Doc container · Table container
//   from a PAGE        Board · Document · Canvas · Table
//   from a PANEL       Board · Document · Canvas · Table · Folder
//
// (User: *"it should use quick add, not a dedicated add container button"* —
// every one of those affordances ALREADY was quick-add; the wording is what
// made a page's read like a different control.)
//
// Only the LABEL is decided here. The `kind` values are deliberately untouched:
// `tileKindsForRole` records that a "page-folder" KIND would persist as an
// invalid kind on the created page, and that hazard is about the value.
const CONTAINER_TILE_LABEL = { board: "Board container", doc: "Doc container", table: "Table container", canvas: "Canvas container" };
const PAGE_TILE_LABEL = { board: "Board page", doc: "Doc page", table: "Table page", canvas: "Canvas page", folder: "Folder page" };
export function tileMeta(kind, targetRole) {
  const base = KIND_TILE[kind] || { label: kind, desc: "" };
  // `instance` = a container's menu, `container` = a page's menu — both create
  // CONTAINERS from these four kinds.
  if ((targetRole === "instance" || targetRole === "container") && CONTAINER_TILE_LABEL[kind]) {
    return { label: CONTAINER_TILE_LABEL[kind], desc: `Nested ${kind} container` };
  }
  // `page` = a panel's menu — these kinds create PAGES.
  if (targetRole === "page" && PAGE_TILE_LABEL[kind]) {
    return { label: PAGE_TILE_LABEL[kind], desc: KIND_TILE[`page-${kind}`]?.desc || base.desc };
  }
  return base;
}

// Which kinds are placeable in each role's add-menu — used to filter the
// existing-matches list (instances are leaf items + textblocks + artifacts;
// containers carry board/doc/canvas/table; pages add folder).
export const ALLOWED_KINDS_BY_ROLE = {
  instance:  new Set(["board", "textblock", "artifact"]),
  container: new Set(["board", "doc", "canvas", "table"]),
  panel:     new Set(["board"]),
  page:      new Set(["board", "doc", "canvas", "table", "folder"]),
};

// Ordered list of CREATE tiles for a role. Containers/pages/panels map 1:1 to
// their creatable kinds; an instance creates a generic Item (+ a Textblock tile
// when the host wired onAddTextblock). Artifacts aren't blank-creatable (they're
// uploaded), so they never get a create tile — only a search match.
export function tileKindsForRole(targetRole) {
  // A container's "+" (targetRole "instance") can now create the full palette of
  // children: a leaf Item, a Textblock, nested containers (Board/Doc/Table/Canvas),
  // or an Artifact (file upload). The host routes each via createChildInContainer.
  // "image" is the Calibre-style pick: ImagePicker (web search / upload / URL)
  // instead of the artifact tile's bare OS file dialog.
  // Per user 2026-07-29 ("pretty much its to create any occurance type"): every
  // occurrence type a container can hold — the three leaves, all four nested
  // CONTAINER kinds, and all four PAGE kinds (which file a real page in the tree
  // and preview it here).
  if (targetRole === "instance") return [
    "instance", "textblock", "artifact", "image", "browser",
    "board", "doc", "table", "canvas",
    "page-board", "page-doc", "page-table", "page-canvas", "page-folder",
    "wikipedia",
  ];
  if (targetRole === "container") return ["board", "doc", "canvas", "table"];
  // Page role already offers "folder" as a bare kind (it IS the page being
  // created, so there's no container/page ambiguity to disambiguate with a
  // "page-" prefix here — unlike the instance-role nested-page tiles above).
  // `createOfKind` below only strips a "page-" prefix for the destinations
  // that expect it (CommitHelpers.createChildInContainer); ModulePanel's own
  // page-creation path does not, so a "page-folder" tile here would persist
  // a literal (invalid) `kind: "page-folder"` on the created page.
  if (targetRole === "page") return ["board", "doc", "canvas", "table", "folder", "wikipedia"];
  return ["board"]; // panel
}

export default function QuickAddMenu({ targetRole, onSelect, onCreateNew, createLabel, onAddTextblock, hostOccurrence = null, onOpenChange, openTrigger = 0, onCreatePageFromTemplate = null, anchorRef = null }) {
  // Per-slice selectors — the previous full useGridActions() subscription
  // re-rendered EVERY mounted QuickAddMenu (~one per container/page header) on
  // every occurrence write, and each render re-walked the templates tree over
  // all occurrences (templatesByKind) — a top self-time entry in the drop CPU
  // profile. occurrencesById is read at OPEN time via the non-subscribing
  // getter; the module/folder maps are stable across occurrence writes.
  const modulesById = useGridActionsSelector(s => s.modulesById);
  const socket = useGridActionsSelector(s => s.socket);
  const manifestsById = useGridActionsSelector(s => s.manifestsById);
  const foldersById = useGridActionsSelector(s => s.foldersById);
  const fieldsById = useGridActionsSelector(s => s.fieldsById);
  const ctxGrid = useGridActionsSelector(s => s.state.grid);
  const ctxGridId = useGridActionsSelector(s => s.state.gridId) || ctxGrid?._id;
  const getOccMap = useGridActionsSelector(s => s.getOccMap || (() => s.occurrencesById || {}));
  const dispatch = useGridActionsSelector(s => s.dispatch);
  const getState = useGridActionsSelector(s => s.getState);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [pos, setPos] = useState({ top: 0, left: 0 });
  // Field-picker sub-step (instance create): `null` = not picking; `[]` = open
  // with no fields chosen yet. Only opens for the instance Item tile when the
  // grid has at least one field.
  const [pickingFields, setPickingFields] = useState(null);
  // Wikipedia sub-step: null = closed. Same shape as `pickingFields` above —
  // the menu stays OPEN and swaps its body, so Escape/back returns here rather
  // than throwing the gesture away.
  const [wikiOpen, setWikiOpen] = useState(false);
  const [wikiQuery, setWikiQuery] = useState("");
  const [wikiBusy, setWikiBusy] = useState(null);
  const [fieldSearch, setFieldSearch] = useState("");
  // The role each prefilled field was bound with on its siblings, so a `display`
  // field does not arrive as a typable input on the new row. Hand-picked fields
  // are absent here and default to "input".
  const inheritedRolesRef = useRef({});
  // Which inherited fields the siblings keep hidden — carried onto the new row.
  const inheritedHiddenRef = useRef(new Set());
  // Values typed in the picker: fieldId -> raw input value. There is no second
  // screen — a ticked, typeable field renders its own control on its own row
  // (user, 2026-08-22: "just seed the fields themselves so they are at the top
  // of the fields selection ... and being able to enter my own values in that
  // field selection (using the appropriate inputs)"). Nothing is SEEDED: the
  // fields are inherited from the siblings, the values are always yours to
  // type. Nothing is persisted until Create.
  const [pickingValues, setPickingValues] = useState({});
  // Field presets (helpers/fieldPresets): saved field sets + values. Ordered so the presets whose fields the
  // rows already in this container wear come first.
  const [siblingFieldIds, setSiblingFieldIds] = useState([]);
  const presetList = useMemo(() => orderPresets(presetsOf(ctxGrid), siblingFieldIds), [ctxGrid, siblingFieldIds]);
  const getGrid = useCallback(() => getState?.()?.grid || ctxGrid, [getState, ctxGrid]);
  const handleApplyPreset = useCallback((preset) => {
    const { fieldIds, values } = applyPreset(preset, fieldsById);
    setPickingFields(fieldIds);
    setPickingValues(values);
  }, [fieldsById]);
  const handleSavePreset = useCallback((name) => {
    const preset = presetFromPick({ name, fieldIds: pickingFields || [], values: pickingValues });
    const existed = presetsOf(getGrid()).some((p) => p.name.trim().toLowerCase() === preset.name.toLowerCase());
    if (writePresets({ dispatch, socket, getGrid, list: withPreset(presetsOf(getGrid()), preset) })) {
      toast.success(`${existed ? "Updated" : "Saved"} preset "${preset.name}"`);
    }
  }, [pickingFields, pickingValues, dispatch, socket, getGrid]);
  const handleDeletePreset = useCallback((preset) => {
    if (!window.confirm(`Delete the preset "${preset.name}"?`)) return;
    writePresets({ dispatch, socket, getGrid, list: withoutPreset(presetsOf(getGrid()), preset.id) });
  }, [dispatch, socket, getGrid]);
  // Where a page tile files the page it creates, so it shows in the Local/Root
  // tree instead of existing only at the spot it was added.
  const rootFolderId = manifestsById?.[ctxGrid?.manifestId]?.rootFolderId || null;
  const menuRef = useRef(null);
  const btnRef = useRef(null);
  const fileInputRef = useRef(null);

  const reposition = useCallback(() => {
    // `anchorRef`: a host that mounts this menu HIDDEN and opens it imperatively
    // names the control it should open beside. Without it the hidden button's
    // box is 0,0 and the menu opened in the top-left corner of the screen —
    // the manifest folder's "+" looked like it did nothing (2026-10-01).
    const anchor = anchorRef?.current || btnRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    // Measured height when the menu is already up; the 360 default is a
    // worst-case guess used for the first paint only.
    const height = menuRef.current?.getBoundingClientRect?.().height || undefined;
    setPos(menuPosition(rect, window.innerWidth, window.innerHeight, height ? { height } : undefined));
  }, [anchorRef]);

  // Re-position once the menu has REAL dimensions (2026-07-25). The default
  // 360px estimate is much taller than the actual ~240px tile menu, so
  // clicking low in the viewport flipped it above the anchor even when it
  // would have fit below — the user's "menu pops up way above where i clicked".
  useLayoutEffect(() => {
    if (!open) return;
    reposition();
  }, [open, pickingFields, reposition]);

  const handleOpen = useCallback((e) => {
    e.stopPropagation();
    if (!open) reposition();
    setOpen(v => !v);
  }, [open, reposition]);

  // Imperative open: a host bumps `openTrigger` (e.g. an "Add item…" context-menu
  // row) to open this menu without clicking its own + button. Any POSITIVE value
  // opens — INCLUDING the value present at mount, so a host may render the menu
  // lazily (`trigger > 0 && <QuickAddMenu/>`) or bump-then-reveal in one commit;
  // mount-and-open is one honest operation (no 50ms deferral races). 0 = the
  // untriggered initial value on the always-mounted header instances.
  useEffect(() => {
    if (!openTrigger) return;
    if (!open) { reposition(); setOpen(true); }
  }, [openTrigger]); // eslint-disable-line react-hooks/exhaustive-deps

  const closeMenu = useCallback(() => {
    setOpen(false);
    setSearch("");
    setPickingFields(null);
    setPickingValues({});
    setFieldSearch("");
    setWikiOpen(false);
    setWikiQuery("");
    setWikiBusy(null);
  }, []);

  // Sorted, search-filtered field list in THREE sections (user, 2026-08-22:
  // "put the selected fields first, then input fields and then display
  // fields"). Ticked fields used to sort to the top WITHIN a Display and an
  // Input section — which split them across two captions and, on a grid with
  // ~99 display fields, left the ones you can actually type into below the
  // fold. Selected is now its own section regardless of role.
  //
  // Inside Selected the same preference applies one level down: input before
  // display. A display field is written by an operation and carries no control
  // here, so it belongs after the rows you can fill in.
  const fieldSections = useMemo(() => {
    if (pickingFields == null) return [];
    const q = fieldSearch.trim().toLowerCase();
    const all = Object.values(fieldsById || {})
      .filter(f => !f.trashed)
      .filter(f => !q || (f.name || "").toLowerCase().includes(q))
      .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    const sel = new Set(pickingFields);
    const picked = splitDisplayInput(all.filter(f => sel.has(f.id)));
    const rest = splitDisplayInput(all.filter(f => !sel.has(f.id)));
    return [
      { key: "selected", title: "Selected", fields: [...picked.input, ...picked.display] },
      { key: "input", title: "Input", fields: rest.input },
      { key: "display", title: "Display", fields: rest.display },
    ].filter(sec => sec.fields.length);
  }, [fieldsById, pickingFields, fieldSearch]);
  const fieldCount = useMemo(
    () => fieldSections.reduce((n, s2) => n + s2.fields.length, 0), [fieldSections]);

  const toggleFieldPick = useCallback((fieldId) => {
    setPickingFields(prev => {
      if (!Array.isArray(prev)) return [fieldId];
      return prev.includes(fieldId) ? prev.filter(id => id !== fieldId) : [...prev, fieldId];
    });
  }, []);

  // A stand-in for the row about to be created. An occurrence dropdown resolves
  // its option pool against the grid and may scope by ANCESTOR, so the draft has
  // to name the destination as its parent or those fields resolve to nothing —
  // the same class as the 2026-07-07 `_ancestors` gap in the options resolver.
  const draftOccurrence = useMemo(() => (
    hostOccurrence ? { id: "__draft__", parentId: hostOccurrence.id, moduleId: null, fields: {} } : null
  ), [hostOccurrence]);

  // Resolve the option pool the same way FieldRenderer does — one call, not a
  // second implementation. Only select/occurrence read it.
  const fieldWithOptions = useCallback((f) => {
    if (f?.type !== "select" && f?.type !== "occurrence") return f;
    let resolved = { options: [], totalMatched: 0 };
    try {
      resolved = resolveOptions(f,
        { occurrencesById: getOccMap(), modulesById, fieldsById, foldersById },
        draftOccurrence) || resolved;
    } catch { /* a pool that cannot resolve renders as an empty list, never a crash */ }
    return { ...f, meta: { ...f.meta, _resolvedOptions: resolved.options, _totalMatched: resolved.totalMatched } };
  }, [getOccMap, modulesById, fieldsById, foldersById, draftOccurrence]);

  // The picked fields that can actually be given a value here, in pick order.
  const valueFields = useMemo(() => (
    pickingFields ? typeableFields(pickingFields, fieldsById, inheritedRolesRef.current) : []
  ), [pickingFields, fieldsById]);
  // Which of the TICKED fields may carry a typed value. Asked per row while
  // rendering the picker, so the rule that decides it stays `typeableFields`
  // — one source, rather than the row re-deriving "is this typeable" and
  // drifting from the set `confirmCreate` actually reads.
  const typeableIds = useMemo(() => new Set(valueFields.map(f => f.id)), [valueFields]);

  const confirmCreate = useCallback(() => {
    const fieldIds = Array.isArray(pickingFields) ? pickingFields : [];
    // Bindings, not bare ids — the role a prefilled field carried on its
    // siblings has to survive, or a computed `display` field lands on the new
    // row as an empty input box.
    const roles = inheritedRolesRef.current || {};
    onCreateNew?.({
      fieldIds,
      fieldBindings: fieldIds.map(fid => ({ fieldId: fid, role: roles[fid] || "input", ...(inheritedHiddenRef.current?.has?.(fid) ? { hidden: true } : null) })),
      initialFields: toInitialFields(pickingValues),
    });
    closeMenu();
  }, [pickingFields, pickingValues, onCreateNew, closeMenu]);

  // Tile click: create a new occurrence of `kind` immediately. Textblock routes
  // to its dedicated path; the instance Item tile opens the field-picker first
  // (when fields exist); container/page tiles pass the kind to onCreateNew.
  const createOfKind = useCallback((kind) => {
    // Artifact: open the OS file picker; the upload fires on file-select (onFilePicked).
    if (kind === "artifact") { fileInputRef.current?.click(); return; }
    // Wikipedia: a SEARCH step, not an instant create — there is nothing to
    // create until an article is chosen.
    if (kind === "wikipedia") { setWikiQuery(""); setWikiBusy(null); setWikiOpen(true); return; }
    // Image: the global ImagePicker (Search / Upload / URL). The pick hands a
    // URL to the host, which mints a remote-ref image artifact — no OS dialog.
    if (kind === "image") {
      const create = onCreateNew;
      openImagePicker({
        query: "",
        title: "Add image",
        onPick: (url) => { if (url) create?.({ fieldIds: [], kind: "artifact", url }); },
      });
      closeMenu();
      return;
    }
    if (kind === "textblock") {
      if (onAddTextblock) onAddTextblock();
      else onCreateNew?.({ fieldIds: [], kind: "textblock" });
      closeMenu();
      return;
    }
    if (targetRole === "instance" && (kind === "instance" || kind == null)) {
      const hasFields = Object.values(fieldsById || {}).some(f => !f.trashed);
      if (hasFields) {
        // PRE-PICK WHAT THE SIBLINGS ALREADY WEAR (user, 2026-08-21: "so if i
        // have add an ingrediant, it already has all those fields set"). The
        // picker opens with them ticked rather than empty, so the common case
        // is one Enter and the uncommon case is unticking. Read through the
        // non-subscribing occurrence getter — the same one the existing-matches
        // list uses — so an always-mounted header menu costs nothing until it
        // is opened.
        const occMap = getOccMap?.() || {};
        const inherited = hostOccurrence
          ? siblingFieldBindings(occMap[hostOccurrence.id] || hostOccurrence, occMap, modulesById)
          : [];
        inheritedRolesRef.current = Object.fromEntries(inherited.map(b => [b.fieldId, b.role]));
        inheritedHiddenRef.current = new Set(inherited.filter(b => b.hidden).map(b => b.fieldId));
        setPickingFields(inherited.map(b => b.fieldId));
        setSiblingFieldIds(inherited.map(b => b.fieldId));
        return;
      }
      onCreateNew?.({ fieldIds: [], kind: "instance" });
      closeMenu();
      return;
    }
    // A page tile needs the page's home in the tree. Resolved HERE (the menu is
    // the only layer holding manifestsById) and passed to the host, which hands
    // it to createChildInContainer — hosts have no reason to know about folders.
    if (kind.startsWith("page-")) {
      onCreateNew?.({ fieldIds: [], kind, folderId: rootFolderId });
      closeMenu();
      return;
    }
    onCreateNew?.({ fieldIds: [], kind });
    closeMenu();
  }, [targetRole, fieldsById, onCreateNew, onAddTextblock, closeMenu, rootFolderId]);

  // Artifact tile → OS file picker → route the File through onCreateNew so the
  // host (createChildInContainer) uploads it into THIS container.
  const onFilePicked = useCallback((e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) onCreateNew?.({ fieldIds: [], kind: "artifact", file });
    closeMenu();
  }, [onCreateNew, closeMenu]);

  // Close on outside click or Escape.
  useEffect(() => {
    if (!open) return;
    const handle = (e) => {
      if (clickedInsidePortalLayer(e.target)) return;
      if (menuRef.current && !menuRef.current.contains(e.target) && !btnRef.current?.contains(e.target)) {
        closeMenu();
      }
    };
    const handleKeyDown = (e) => {
      if (e.key === "Escape") { e.preventDefault(); closeMenu(); }
    };
    document.addEventListener("mousedown", handle);
    document.addEventListener("keydown", handleKeyDown);
    return () => { document.removeEventListener("mousedown", handle); document.removeEventListener("keydown", handleKeyDown); };
  }, [open, closeMenu]);

  // Keep the menu open on scroll — reposition to follow the anchor button.
  useEffect(() => {
    if (!open) return;
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    return () => {
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
    };
  }, [open, reposition]);

  // Notify on real open/close TRANSITIONS only — a fresh mount stays silent, so
  // hosts don't need a was-open ref to ignore the initial `false`.
  const prevOpenRef = useRef(open);
  useEffect(() => {
    if (prevOpenRef.current === open) return;
    prevOpenRef.current = open;
    onOpenChange?.(open);
  }, [open, onOpenChange]);

  // …and report the close when the menu is UNMOUNTED while still open. The
  // transition effect above can't: it only runs while mounted, so a host that
  // holds a forced-open class never heard the close and kept it forever —
  // InsertGap's `insert-gap--open` is what pinned those blue insert lines on
  // screen (user 2026-07-31: "frozen highlight quick add buttons… they get
  // stuck"). A doc/board list re-render is enough to unmount an open menu, so
  // this is not a rare path; it just leaves no trace when it happens.
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  useEffect(() => () => {
    if (prevOpenRef.current) onOpenChangeRef.current?.(false);
  }, []);

  // All role-matching modules (existing-matches pool). Skip kinds that aren't
  // placeable in this role's context.
  const matchingModules = useMemo(() => {
    if (!open) return []; // menu closed → nothing rendered, skip the walk
    const allowedKinds = ALLOWED_KINDS_BY_ROLE[targetRole] || null;
    return Object.values(modulesById || {})
      .filter(m => !m.trashed)
      .filter(m => {
        const role = m.role || "instance";
        if (role !== targetRole) return false;
        if (allowedKinds && m.kind && !allowedKinds.has(m.kind)) return false;
        return true;
      });
  }, [open, modulesById, targetRole]);

  const filteredModules = useMemo(() => {
    const q = search.trim().toLowerCase();
    return matchingModules
      .filter(m => !q || (m.label || m.name || "").toLowerCase().includes(q))
      .sort((a, b) => (a.label || "").localeCompare(b.label || ""))
      .slice(0, 30);
  }, [matchingModules, search]);

  // Where each result lives, top-down (user, 2026-12-10: "each search result should show their location as well
  // (from root)"). One pass over the rows for the whole list, only while a query is typed.
  const resultPlaces = useMemo(() => {
    if (!search.trim() || !filteredModules.length) return new Map();
    return placesOfModules(filteredModules.map((m) => m.id), { occurrencesById: getOccMap(), modulesById, foldersById });
  }, [search, filteredModules, getOccMap, modulesById, foldersById]);

  const tileKinds = useMemo(() => tileKindsForRole(targetRole), [targetRole]);

  const gridId = ctxGridId;
  const allowedKinds = ALLOWED_KINDS_BY_ROLE[targetRole];
  // Page-role rows double as "create a NEW page from this template" (Task 4 —
  // one create-page menu) rather than the append-into-host path every other
  // role uses. That branch needs `onCreatePageFromTemplate`; a host that
  // hasn't wired it yet (e.g. ModulePanel, not yet) must not be shown tiles
  // it can't act on — so the whole page-role row set is gated on the prop.
  const templateRows = useMemo(() => {
    // Only computed while the menu is OPEN — templatesByKind walks every
    // occurrence per templates-folder, which is far too hot to run per render
    // across ~180 mounted menus. The map is a fresh read at open time.
    if (!open || !hostOccurrence || !gridId || !allowedKinds) return [];
    if (targetRole === "page" && !onCreatePageFromTemplate) return [];
    const lookups = { manifestsById, foldersById, occurrencesById: getOccMap(), modulesById };
    const rows = [];
    for (const k of allowedKinds) {
      for (const tpl of templatesByKind(lookups, gridId, k)) {
        // Resolve the name HERE, where the lookups are in hand — a template is
        // named by its module label (0035 unset meta.templateName), and the
        // spread copy below carries no way to resolve it at render time.
        rows.push({ ...tpl, _templateKind: k, _templateLabel: templateLabelOf(lookups, tpl) });
      }
    }
    return rows;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, manifestsById, foldersById, modulesById, getOccMap, gridId, allowedKinds, hostOccurrence, targetRole, onCreatePageFromTemplate]);

  // Dormant unless the sub-step is open — `provider: null` makes the hook do
  // nothing at all, so every other QuickAddMenu on the grid (one per header)
  // costs no request.
  const wiki = useProviderSearch({ provider: wikiOpen ? "wikipedia" : null, query: wikiQuery });

  /**
   * Import the chosen article as a page, under whatever the "+" was clicked on.
   *
   * It calls `convertLinkToPage` — the SAME server import the right-click
   * "Convert to page" uses — rather than a second importer. A searched article
   * and a dropped link must produce the same page, and 2026-08-08 (10) is the
   * rule: when two paths would do the same write, they share the callee.
   */
  const importWikipedia = useCallback(async (result) => {
    // The payload is built by a PURE function so it can be asserted without
    // mounting this menu — see its header for why that matters here.
    const req = buildWikipediaImport(result, { gridId, hostOccurrence });
    // The tile says Wikipedia; a result that is not one is refused rather than
    // imported under a button that promised otherwise.
    if (!req) { toast?.("That result has no Wikipedia article to import."); return; }
    const { url, title } = req;
    setWikiBusy(url);
    // NOT closed yet, deliberately: the fetch-and-build is seconds long, and a
    // menu that vanishes on click leaves the user with no sign anything is
    // happening — the `progressIntake` lesson (2026-08-08 (9)), where silence
    // was indistinguishable from a drop that did nothing.
    const res = await convertLinkToPage({ socket, ...req });
    setWikiBusy(null);
    if (res?.ok) { toast?.success?.(`Imported “${title}”`) ?? toast?.(`Imported “${title}”`); closeMenu(); }
    // The server hands back WHY (`safeFetchUrl`'s own reason), so the failure
    // says "timed out" or "not a web page" rather than a generic shrug.
    else toast?.(`Could not import “${title}”${res?.error ? `: ${res.error}` : ""}`);
  }, [socket, gridId, hostOccurrence, closeMenu]);

  const picking = pickingFields != null;

  return (
    <>
      <button
        ref={btnRef}
        onClick={handleOpen}
        title={`Add ${targetRole}`}
        style={{
          background: "none", border: "none", cursor: "pointer",
          color: "var(--text-faint)", padding: "0 3px",
          display: "flex", alignItems: "center", justifyContent: "center",
          opacity: 0.5, transition: "opacity 0.15s", height: 20, width: 20,
        }}
        className="quick-add-btn"
      >
        <Plus size={12} />
      </button>
      <input ref={fileInputRef} type="file" style={{ display: "none" }} onChange={onFilePicked} />

      {open && (
        <MenuSurface
          surfaceRef={menuRef}
          position={{ top: pos.top, left: pos.left }}
          // Above the file viewer (1301) and its full-screen card (1310): a "+" inside a viewer
          // tile's notes opened the menu UNDERNEATH the viewer (user, 2026-10-20).
          zIndex={1320}
          onClose={() => setOpen(false)}
          onClick={(e) => e.stopPropagation()}
          style={{
            background: "var(--body-bg, #1a1c1e)",
            border: "1px solid var(--border-default)", borderRadius: 6,
            width: 260, maxHeight: 360, overflow: "hidden",
            display: "flex", flexDirection: "column",
            boxShadow: "var(--menu-shadow-2)", fontFamily: "var(--font-mono)",
          }}
        >
          {wikiOpen ? (
            // ── Wikipedia sub-step ──────────────────────────────────────────
            <>
              <button onClick={() => { setWikiOpen(false); setWikiQuery(""); }} style={backBtnStyle}>
                <ChevronLeft size={10} /> Back
              </button>
              <div style={{ position: "relative", borderBottom: "1px solid var(--border-subtle)" }}>
                <Search size={11} style={{ position: "absolute", left: 8, top: "50%", transform: "translateY(-50%)", color: "var(--text-faint)" }} />
                <input
                  autoFocus value={wikiQuery} onChange={(e) => setWikiQuery(e.target.value)}
                  aria-label="Search Wikipedia…" placeholder="Search Wikipedia…"
                  style={{ width: "100%", padding: "7px 8px 7px 24px", background: "none", border: "none", outline: "none",
                           color: "var(--text-primary)", fontSize: 11, fontFamily: "var(--font-mono)" }}
                />
              </div>
              <div style={{ overflowY: "auto", flex: 1 }}>
                {/* An empty list DURING a search is never rendered as "nothing
                    found" — the hook keeps the two states apart on purpose. */}
                {wiki.state === "searching" && <div style={emptyStyle}>Searching Wikipedia…</div>}
                {wiki.state === "error" && <div style={emptyStyle}>Wikipedia search is unavailable.</div>}
                {wiki.state === "done" && wiki.results.length === 0 && (
                  <div style={emptyStyle}>No articles match “{wikiQuery.trim()}”</div>
                )}
                {wiki.state === "idle" && !wikiQuery.trim() && (
                  <div style={emptyStyle}>Type to search Wikipedia.</div>
                )}
                {wiki.results.map((r) => {
                  const busy = wikiBusy && wikiBusy === wikipediaUrlOf(r);
                  return (
                    <button
                      key={`${r.provider}:${r.externalId ?? r.url}`}
                      disabled={!!wikiBusy}
                      onClick={() => importWikipedia(r)}
                      style={{ display: "flex", flexDirection: "column", gap: 2, width: "100%", padding: "6px 9px",
                               background: "none", border: "none", cursor: wikiBusy ? "default" : "pointer",
                               opacity: wikiBusy && !busy ? 0.45 : 1,
                               color: "var(--text-primary)", fontSize: 11, fontFamily: "var(--font-mono)", textAlign: "left" }}
                      onMouseEnter={(e) => { if (!wikiBusy) e.currentTarget.style.background = "var(--input-bg)"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = "none"; }}
                    >
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {busy ? "Importing…" : pageTitleOf(r)}
                      </span>
                      {r.subtitle && (
                        <span style={{ fontSize: 9, color: "var(--text-faint)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {r.subtitle}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </>
          ) : picking ? (
            // ── Field-picker sub-step (instance create) ──────────────────────
            // The SAME panel the add-an-option flow opens (user, 2026-09-06:
            // "should have the same field picker as the quick add menu"). It was
            // written here first; it lives in FieldPickerPanel now so there is
            // one of it rather than two that drift.
            <FieldPickerPanel
              fieldsById={fieldsById}
              picked={pickingFields}
              values={pickingValues}
              onToggle={toggleFieldPick}
              onSetValue={(fid, nv) => setPickingValues(p => ({ ...p, [fid]: nv }))}
              onConfirm={confirmCreate}
              onSkip={() => { onCreateNew?.({ fieldIds: [] }); closeMenu(); }}
              onBack={() => { setPickingFields(null); setFieldSearch(""); }}
              title={`Pick fields to attach to the new ${targetRole}`}
              parentOccurrence={hostOccurrence}
              inheritedRoles={inheritedRolesRef.current}
              getOccMap={getOccMap}
              modulesById={modulesById}
              foldersById={foldersById}
              presets={presetList}
              onApplyPreset={handleApplyPreset}
              onSavePreset={handleSavePreset}
              onDeletePreset={handleDeletePreset}
            />
          ) : (
            // ── Unified: search + type tiles + existing matches + templates ──
            <>
              <div style={{ position: "relative", flexShrink: 0 }}>
                <Search size={11} style={{ position: "absolute", left: 9, top: "50%", transform: "translateY(-50%)", color: "var(--text-faint)" }} />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  aria-label={`Search ${targetRole}s…`} placeholder={`Search ${targetRole}s…`}
                  style={{ background: "var(--input-bg)", border: "none", borderBottom: "1px solid var(--border-subtle)", padding: "7px 8px 7px 26px", fontSize: 11, color: "var(--text-primary)", outline: "none", fontFamily: "var(--font-mono)", width: "100%", boxSizing: "border-box" }}
                />
              </div>

              {/* Existing matches — dropdown directly under the search, only while searching */}
              {search.trim() && (
                // flexShrink 0: the menu is a 360px column, and with a long Templates block (a
                // Schedule slot carries nine) this list was the only part that could shrink —
                // it collapsed to 1px, so typing showed nothing at all (user, 2026-12-10).
                <div style={{ maxHeight: 168, flexShrink: 0, overflowY: "auto", borderBottom: "1px solid var(--border-subtle)", background: "var(--input-bg)" }}>
                  {filteredModules.map(m => {
                    const { Icon, color } = getModuleTypeBadge(m);
                    return (
                      <button
                        key={m.id}
                        onClick={() => { onSelect?.(m); closeMenu(); }}
                        style={{ display: "flex", alignItems: "center", gap: 7, width: "100%", padding: "5px 9px", background: "none", border: "none", cursor: "pointer", color: "var(--text-primary)", fontSize: 11, fontFamily: "var(--font-mono)", textAlign: "left" }}
                        onMouseEnter={(e) => e.currentTarget.style.background = "var(--input-bg)"}
                        onMouseLeave={(e) => e.currentTarget.style.background = "none"}
                      >
                        <Icon size={12} color={color} style={{ flexShrink: 0 }} />
                        <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.label || m.name || "Untitled"}</span>
                          {resultPlaces.get(m.id) && (() => {
                            const { path, count } = resultPlaces.get(m.id);
                            const where = path.join(" › ") || "(top level)";
                            // The deepest names say the most; a long path keeps its top and its last three.
                            const shown = path.length > 4 ? [path[0], "…", ...path.slice(-3)].join(" › ") : where;
                            return (
                              <span title={where} style={{ fontSize: 9, color: "var(--text-faint)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {shown}{count > 1 ? ` · +${count - 1} more` : ""}
                              </span>
                            );
                          })()}
                        </span>
                        {m.kind && m.kind !== "board" && (
                          <span style={{ fontSize: 9, color: "var(--text-faint)", flexShrink: 0 }}>{m.kind}</span>
                        )}
                      </button>
                    );
                  })}
                  {filteredModules.length === 0 && (
                    <div style={emptyStyle}>No {targetRole}s match “{search.trim()}”</div>
                  )}
                </div>
              )}

              {/* Type tiles — instant create (scrolls when the open search list needs the room) */}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, padding: "8px", borderBottom: "1px solid var(--border-subtle)", flex: "0 1 auto", minHeight: 0, overflowY: "auto" }}>
                {tileKinds.map(kind => {
                  const isPageTile = kind.startsWith("page-");
                  const baseKind = isPageTile ? kind.slice("page-".length) : kind;
                  const tileRole = isPageTile ? "page"
                    : kind === "instance" ? "instance"
                    : kind === "textblock" ? "textblock"
                    : (kind === "artifact" || kind === "image") ? "artifact"
                    : "container";
                  const { Icon, color } = getModuleTypeBadge({ role: tileRole, kind: ["instance", "textblock", "artifact"].includes(kind) ? undefined : baseKind });
                  const meta = tileMeta(kind, targetRole);
                  return (
                    <button
                      key={kind}
                      onClick={() => createOfKind(kind)}
                      title={meta.desc}
                      style={{
                        display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 4,
                        width: 72, height: 58, padding: "6px 4px",
                        background: "var(--input-bg)", border: "1px solid var(--border-subtle)", borderRadius: 6,
                        cursor: "pointer", color: "var(--text-primary)", fontFamily: "var(--font-mono)",
                        transition: "border-color 0.12s, background 0.12s, box-shadow 0.12s, transform 0.1s",
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.borderColor = "var(--border-default)"; e.currentTarget.style.background = "var(--input-bg)"; e.currentTarget.style.boxShadow = "var(--menu-shadow-1)"; e.currentTarget.style.transform = "translateY(-1px)"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.borderColor = "var(--border-subtle)"; e.currentTarget.style.background = "var(--input-bg)"; e.currentTarget.style.boxShadow = "none"; e.currentTarget.style.transform = "none"; }}
                      onMouseDown={(e) => { e.currentTarget.style.transform = "translateY(0)"; }}
                    >
                      <span style={{ width: 26, height: 26, borderRadius: 6, background: color, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                        <Icon size={14} color="var(--on-accent)" />
                      </span>
                      <span style={{ fontSize: 10, fontWeight: 600, lineHeight: 1 }}>{meta.label}</span>
                    </button>
                  );
                })}
              </div>

              {/* Templates */}
              {templateRows.length > 0 && (
                <div style={{ borderTop: "1px solid var(--border-subtle)", padding: "6px 8px", flex: "0 1 auto", minHeight: 0, overflowY: "auto" }}>
                  <div style={{ fontSize: 9, color: "var(--text-faint)", marginBottom: 4, textTransform: "uppercase", letterSpacing: "0.06em" }}>Templates</div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                    {templateRows.map(tpl => (
                      <button
                        key={tpl.id}
                        onClick={() => {
                          if (targetRole === "page") {
                            // Create-a-page case: the host owns the actual
                            // CommitHelpers.createPage + commitApplyTemplate
                            // (mode:"merge") sequence — this menu only knows
                            // WHICH template + kind was picked.
                            onCreatePageFromTemplate?.({ templateOccId: tpl.id, kind: tpl._templateKind });
                          } else {
                            commitApplyTemplate(socket, { templateOccurrenceId: tpl.id, targetOccurrenceId: hostOccurrence.id, mode: "append" });
                          }
                          closeMenu();
                        }}
                        style={{ fontSize: 11, padding: "3px 8px", borderRadius: 4, border: "1px solid var(--border-default)", background: "transparent", color: "var(--text-primary)", cursor: "pointer", fontFamily: "var(--font-mono)" }}
                        title={targetRole === "page" ? `Create page from template: ${tpl._templateLabel}` : `Apply template: ${tpl._templateLabel}`}
                      >
                        📋 {tpl._templateLabel}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </MenuSurface>
      )}
    </>
  );
}

const backBtnStyle = { display: "inline-flex", alignItems: "center", gap: 4, padding: "5px 8px", background: "none", border: "none", borderBottom: "1px solid var(--border-subtle)", cursor: "pointer", color: "var(--text-muted)", fontSize: 10, fontFamily: "var(--font-mono)", textAlign: "left" };
const emptyStyle = { padding: "8px", fontSize: 10, color: "var(--text-faint)", textAlign: "center" };
