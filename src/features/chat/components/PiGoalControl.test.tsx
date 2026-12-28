import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { ipc, type PiGoalSnapshot } from "@/lib/ipc";
import { useChatStore, type ActiveSession } from "../store";
import { EMPTY_SESSION, runRouting } from "../store/stream";
import { piRuntime } from "../store/pi-runtime";
import { goalCommand, PiGoalControl } from "./PiGoalControl";
import type { PiGoalPanel } from "./PiGoalPanel";

vi.mock("@/lib/ipc", () => ({
  ipc: { piGoalRead: vi.fn(), piGoalLimitsWrite: vi.fn(), piGoalControl: vi.fn() },
}));
let panel: ComponentProps<typeof PiGoalPanel>;
vi.mock("./PiGoalPanel", () => ({
  PiGoalPanel: (props: typeof panel) => { panel = props; return null; },
}));

const tab = { engine: "pi", workspacePath: "/ws", sessionId: "first" };
const other = { ...tab, workspacePath: "/other", sessionId: "second" };
const key = "pi/first";
const limits = { revision: "a", automaticTurns: 25, noProgressTurns: 3 };
const goal = {
  id: "one", text: "build", status: "paused", iteration: 2, automaticModelTurns: 1,
  tokensUsed: 50, tokenBudget: 900, updatedAt: 1, safetyPauseCause: null, waiting: false,
};
const snapshot = { goal, limits };
const original = useChatStore.getState().send;
const send = vi.fn<typeof original>();
let root: Root;
async function render(target: ActiveSession = tab, streaming = false) {
  await act(async () => root.render(
    <PiGoalControl key={JSON.stringify([target.workspacePath, target.sessionId])} tab={target} streaming={streaming} />,
  ));
}
async function open() {
  await act(async () => panel.onOpenChange(true));
}
async function action(request: Parameters<typeof panel.onAction>[0], ok: boolean) {
  await act(async () => { expect(await panel.onAction(request)).toBe(ok); });
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  await i18n.changeLanguage("en");
  root = createRoot(document.createElement("div"));
  vi.mocked(ipc.piGoalRead).mockResolvedValue(snapshot);
  send.mockResolvedValue(true);
  useChatStore.setState({ active: other, openTabs: [tab, other], send, streamingByKey: {},
    bySession: { [key]: { ...EMPTY_SESSION } } });
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  runRouting.clear();
  piRuntime.forget(tab.sessionId);
  useChatStore.setState({ send: original });
});

it("protects the native command grammar without altering multiline objectives", () => {
  expect(goalCommand({ action: "start", objective: " 中文🙂\n第二行 ", tokenBudget: 123 }))
    .toBe("/goal --tokens 123 中文🙂\n第二行");
  expect(goalCommand({ action: "edit", objective: "clear" })).toBe("/goal edit clear");
  for (const text of ["", "stop", "status", "pause now", "edit\nhi", "clear", "resume", "--tokens 9 x", "a".repeat(4001)]) {
    expect(goalCommand({ action: "start", objective: text })).toBeNull();
  }
  for (const tokenBudget of [0, -1, 1.1, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(goalCommand({ action: "edit", objective: "test", tokenBudget })).toBeNull();
  }
  expect(goalCommand({ action: "terminate" })).toBeNull();
});

it("loads only on demand, discards old reads, and restores each session independently", async () => {
  const old = Promise.withResolvers<PiGoalSnapshot>();
  vi.mocked(ipc.piGoalRead).mockReturnValueOnce(old.promise);
  await render();
  expect(ipc.piGoalRead).not.toHaveBeenCalled();
  await open();
  expect(panel.loading).toBe(true);
  await render(other);
  expect(panel.snapshot).toBeNull();
  await open();
  expect(ipc.piGoalRead).toHaveBeenLastCalledWith("/other", "second");
  await act(async () => old.resolve({ limits, goal: null }));
  expect(panel.snapshot).toEqual(snapshot);
  await render();
  await open();
  expect(ipc.piGoalRead).toHaveBeenLastCalledWith("/ws", "first");
  expect(panel.snapshot?.goal?.tokensUsed).toBe(50);
});

it("targets the owning tab and does not treat spawn as a checkpoint or replay on timeout", async () => {
  await render();
  await open();
  await action({ action: "resume" }, true);
  expect(send).toHaveBeenCalledExactlyOnceWith("/goal resume", [], expect.anything(), tab);
  expect(panel.busy).toBe(true);
  await action({ action: "resume" }, false);
  await act(async () => vi.advanceTimersByTimeAsync(15500));
  expect(panel.busy).toBe(false);
  expect(panel.error).toBe(i18n.t("chat.piRuntime.goalUnconfirmed"));
  expect(send).toHaveBeenCalledTimes(1);
});

it("waits for the edited goal and its actual budget, preserving usage", async () => {
  await render();
  await open();
  await action({ action: "edit", objective: "fix", tokenBudget: 1200 }, true);
  expect(panel.busy).toBe(true);
  vi.mocked(ipc.piGoalRead).mockResolvedValue({ limits, goal: { ...goal, id: "two", text: "fix", tokenBudget: 1200 } });
  await act(async () => vi.advanceTimersByTimeAsync(600));
  expect(panel.busy).toBe(false);
  expect(panel.snapshot?.goal).toMatchObject({ tokensUsed: 50, id: "two" });
  await act(async () => panel.onOpenChange(false));
  vi.clearAllMocks();
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(ipc.piGoalRead).not.toHaveBeenCalled();
});

it("starts with no native id and does not reuse a pending tab after migration", async () => {
  vi.mocked(ipc.piGoalRead).mockResolvedValue({ goal: null, limits });
  const fresh = { ...tab, sessionId: null };
  await render(fresh);
  await open();
  await action({ action: "start", objective: "first", tokenBudget: 20 }, true);
  expect(send).toHaveBeenCalledExactlyOnceWith("/goal --tokens 20 first", [], expect.anything(), fresh);
  vi.mocked(ipc.piGoalRead).mockResolvedValue(snapshot);
  await render();
  await open();
  expect(panel.snapshot).toEqual(snapshot);
  expect(panel.busy).toBe(false);
});

it("rejects a replaced checkpoint or a tab switch during the pre-send read", async () => {
  await render();
  await open();
  vi.mocked(ipc.piGoalRead).mockResolvedValueOnce({ limits, goal: { ...goal, id: "replaced" } });
  await action({ action: "clear" }, false);
  const check = Promise.withResolvers<PiGoalSnapshot>();
  vi.mocked(ipc.piGoalRead).mockReturnValueOnce(check.promise);
  let pending!: Promise<boolean>;
  act(() => { pending = panel.onAction({ action: "clear" }); });
  await render(other);
  check.resolve(snapshot);
  expect(await pending).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it.each([
  { loading: true }, { deliveryUncertain: true }, { queue: [{}] }, { compaction: {} },
  { messages: [{ question: { status: "pending" } }] },
])("never sends over pending session work: %j", async (patch) => {
  useChatStore.setState({ bySession: { [key]: { ...EMPTY_SESSION, ...patch } as typeof EMPTY_SESSION } });
  await render();
  await open();
  await action({ action: "resume" }, false);
  expect(send).not.toHaveBeenCalled();
  expect(panel.error).toBe(i18n.t("chat.piRuntime.goalSessionBusy"));
});

it("routes live-only termination to one exact run; stale and ambiguous runs are rejected", async () => {
  vi.mocked(ipc.piGoalRead).mockRejectedValue("PI_GOAL_SESSION_NOT_INDEXED");
  runRouting.set("a", key);
  runRouting.set("other", "pi/second");
  useChatStore.setState({ streamingByKey: { [key]: true } });
  piRuntime.accept("first", { engine: "pi", runId: "a", sessionId: "first", seq: 1, kind: "pi_runtime", data: { status: "800 tok left" } });
  await render(tab, true);
  await open();
  expect(panel.snapshot).toBeNull();
  expect(panel.liveStatus).toBe("800 tok left");
  await action({ action: "terminate" }, true);
  expect(ipc.piGoalControl).toHaveBeenCalledExactlyOnceWith("/ws", "first", "a", "terminate");
  runRouting.set("b", key);
  await action({ action: "pause" }, false);
  runRouting.delete("a");
  await action({ action: "pause" }, false);
  expect(ipc.piGoalControl).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
});

it("resumes parked RPC directly and never falls back to send on a lost response", async () => {
  piRuntime.accept("first", { engine: "pi", runId: "a", sessionId: "first", seq: 2, kind: "done", data: { awaitingFollowup: true } });
  vi.mocked(ipc.piGoalControl).mockRejectedValue("CCGUI_PI_GOAL_TIMEOUT");
  await render();
  await open();
  await action({ action: "resume" }, false);
  expect(panel.error).toBe(i18n.t("chat.piRuntime.goalUnconfirmed"));
  expect(ipc.piGoalControl).toHaveBeenCalledExactlyOnceWith("/ws", "first", "a", "resume");
  await action({ action: "clear" }, false);
  expect(send).not.toHaveBeenCalled();
});

it("writes only edited global limits with the observed revision and reports conflicts", async () => {
  await render();
  await open();
  vi.mocked(ipc.piGoalLimitsWrite).mockRejectedValue("Pi goal settings changed; reload before saving.");
  await act(async () => { expect(await panel.onSaveLimits(null, 8, "a")).toBe(false); });
  expect(ipc.piGoalLimitsWrite).toHaveBeenCalledExactlyOnceWith("/ws", { automaticTurns: null, noProgressTurns: 8, revision: "a" });
  expect(panel.error).toBe(i18n.t("chat.piRuntime.goalLimitsChanged"));
  expect(send).not.toHaveBeenCalled();
});
