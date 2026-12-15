// @vitest-environment jsdom
// An update another tab's OPERATIONS wrote does not run operations again here.
//
// 2026-12-15 (user: "the performance of the transactions and of the app in general on first time runs of the day").
// Profiled on prod: a first-of-day load writes ~290 rows (the day's columns, tracker labels, counts). Every OTHER
// open tab receives each one as `occurrence_updated` and, for each, rebuilt the whole-grid parent index and the
// merged occurrence map (~63k rows) and re-ran every matching operation — work the writing tab had already done,
// whose own writes it then sent again. The server now says whether a write was DERIVED (no gesture id — the same
// test undo uses); a derived echo is applied to the data and the feeds, but fires no operations.
import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("../helpers/operationExecutor", async (orig) => {
  const real = await orig();
  return { ...real, runMatchingOperations: vi.fn(() => []), runMatchingOperationsSliced: vi.fn(async () => []) };
});
vi.mock("../helpers/feedSync", () => ({ syncAllFeeds: vi.fn(() => ({ minted: 0, swept: 0 })) }));

const { bindSocketToStore } = await import("../state/bindSocketToStore");
const { runMatchingOperations, runMatchingOperationsSliced } = await import("../helpers/operationExecutor");

function mount() {
  const listeners = {};
  const socket = { connected: true, on(e, fn) { listeners[e] = fn; }, off() {}, emit() {}, _trigger(e, ...a) { listeners[e]?.(...a); } };
  const op = { id: "op1", name: "Count", enabled: true, triggerTypes: ["onChange"], triggerObjects: [{ eventType: "onChange", subjectType: "field", targetId: "f1" }], pipeline: { steps: [] } };
  const stateRef = { current: { gridId: "g", modules: [{ id: "m", role: "instance" }], operations: [op], fields: [{ id: "f1", name: "N", type: "number" }],
    occurrences: [{ id: "row", moduleId: "m", gridId: "g", fields: { f1: { value: 1 } } }] } };
  bindSocketToStore(socket, () => {}, stateRef);
  return socket;
}
const ran = () => runMatchingOperations.mock.calls.length + runMatchingOperationsSliced.mock.calls.length;

beforeEach(() => { runMatchingOperations.mockClear(); runMatchingOperationsSliced.mockClear(); });

describe("an echo of another tab's derived write", () => {
  test("a person's edit in another tab still runs operations here", () => {
    const socket = mount();
    socket._trigger("occurrence_updated", { occurrence: { id: "row", moduleId: "m", gridId: "g", fields: { f1: { value: 2 } } } });
    expect(ran()).toBeGreaterThan(0);
  });

  test("an operation's write in another tab runs none", () => {
    const socket = mount();
    socket._trigger("occurrence_updated", { occurrence: { id: "row", moduleId: "m", gridId: "g", fields: { f1: { value: 3 } } }, derived: true });
    expect(ran()).toBe(0);
  });
});
