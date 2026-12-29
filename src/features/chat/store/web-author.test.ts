import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePluginHubStore, type WebChatBinding } from "@/features/plugins/hub/store";
import { studioRequest } from "@/features/plugins/studio/api";
import { ipc } from "@/lib/ipc";
import i18n from "@/lib/i18n";
import { useChatStore } from "../store";
import { handleEngineEvents, type EngineEventDeps } from "./engine-events";
import { runRouting, settledRuns, untrackRun } from "./stream";

const desktop = vi.hoisted(() => ({ web: false, label: "main" }));
vi.mock("@/lib/transport", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/transport")>(),
  get isWeb() { return desktop.web; },
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: desktop.label }) }));
vi.mock("@/features/plugins/studio/api", () => ({ studioRequest: vi.fn(async () => null) }));

const workspace = { path: "/project", id: "w", name: "Project", groupId: null, sortOrder: null, lastOpenedAt: null };
const tab = { engine: "pi", sessionId: null, workspacePath: workspace.path };
const pending = "new:pi:/project";
const binding: WebChatBinding = {
  workspaceId: workspace.id, workspacePath: workspace.path, sessionId: "", sessionTitle: "",
  id: "page", revision: "r1", name: "Notes", author: { panelId: "panel", mode: "edit", html: "<private>" },
};
const chat = useChatStore.getState;
const panel = () => usePluginHubStore.getState().webChat;
const deps: EngineEventDeps = {
  set: useChatStore.setState, get: chat, drainQueue: vi.fn(), markUnseenIfBackground: vi.fn(),
  upsertSessionMeta: vi.fn(),
};
function announce(runId: string, id: string) {
  handleEngineEvents([{ engine: "pi", kind: "session", runId, sessionId: null, data: id, seq: 1 }], deps);
}
function done(runId: string, sessionId: string | null) {
  handleEngineEvents([{ engine: "pi", kind: "done", runId, sessionId, data: {}, seq: 2 }], deps);
}

beforeEach(() => {
  desktop.web = false;
  desktop.label = "main";
  useChatStore.setState({
    active: tab, activeEngine: "pi", openTabs: [tab], workspaces: [workspace], sessions: [],
    engines: [{ id: "pi", enabled: true, available: true, supportsImages: true, permissions: [] }],
    refreshSessionUsage: vi.fn(async () => {}),
  });
  usePluginHubStore.setState({ webChat: binding });
  vi.spyOn(ipc, "sendMessage").mockImplementation(async ({ runId }) => ({ runId: runId!, sessionId: null }));
});
afterEach(() => {
  usePluginHubStore.setState(usePluginHubStore.getInitialState(), true);
  useChatStore.setState(useChatStore.getInitialState(), true);
  for (const id of runRouting.keys()) untrackRun(id);
  runRouting.clear();
  settledRuns.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

it.each(["event first", "receipt first", "event only"])("adopts the precise run before active changes (%s)", async order => {
  const ready = Promise.withResolvers<null>();
  vi.mocked(studioRequest).mockReturnValueOnce(ready.promise);
  const seen: string[] = [];
  const off = useChatStore.subscribe(({ active }, prev) => {
    if (active !== prev.active) seen.push(panel()?.sessionId ?? "closed");
  });
  vi.mocked(ipc.sendMessage).mockImplementationOnce(async ({ runId }) => {
    expect(panel()?.author?.runId).toBe(runId);
    if (order === "event first") announce(runId!, "native");
    return { runId: runId!, sessionId: order === "event only" ? null : "native" };
  });
  const sending = chat().send("edit", []);
  await vi.waitFor(() => expect(studioRequest).toHaveBeenCalledOnce());
  expect(ipc.sendMessage).not.toHaveBeenCalled();
  expect(panel()?.author?.runId).toBeUndefined();
  ready.resolve(null);
  expect(await sending).toBe(true);
  const request = vi.mocked(ipc.sendMessage).mock.calls[0][0];
  expect(request).toMatchObject({ prompt: "edit", sessionId: null, studioInteractive: true });
  expect(JSON.stringify(request)).not.toContain("<private>");
  expect(studioRequest).toHaveBeenCalledWith(workspace.path, {
    action: "webCollab", op: "authorBind", workspaceId: "w", panelId: "panel", runId: request.runId,
    mode: "edit", id: "page", revision: "r1", name: "Notes", html: "<private>",
  });
  if (order !== "event first") announce(request.runId!, "native");
  off();
  expect(seen).toEqual(["native"]);
  expect(chat().active?.sessionId).toBe("native");
  expect(panel()?.sessionId).toBe("native");
  done(request.runId!, "native");
  expect(await chat().send("continue", [])).toBe(true);
  expect(studioRequest).toHaveBeenCalledOnce();
  const next = vi.mocked(ipc.sendMessage).mock.calls[1][0];
  expect(next.sessionId).toBe("native");
  done(next.runId!, "native");
});

it.each(["rejected", "invalid", "closed", "stopped"])("does not send or lose the draft on %s binding", async reason => {
  vi.mocked(studioRequest).mockImplementationOnce(async () => {
    chat().setDraft(pending, "later");
    if (reason === "rejected") throw new Error("denied");
    if (reason === "invalid") return {};
    if (reason === "closed") usePluginHubStore.getState().stopWebChat(binding);
    if (reason === "stopped") await chat().interrupt();
    return null;
  });
  expect(await chat().send("retry me", ["img"])).toBe(false);
  expect(ipc.sendMessage).not.toHaveBeenCalled();
  expect(panel()?.author?.runId).toBeUndefined();
  expect(chat().drafts[pending]).toBe("retry me\nlater");
  expect(chat().composerAttachments[pending]?.images).toEqual(["img"]);
  if (reason !== "stopped") expect(chat().bySession[pending]?.error).toBe(i18n.t("webChat.bindFailed"));
  expect(chat().bySession[pending]?.messages).toHaveLength(0);
  expect(chat().streamingByKey[pending]).toBeFalsy();
});

it("rebinds without a native ID, omits saved HTML and never follows a different run", async () => {
  usePluginHubStore.setState({ webChat: { ...binding, author: { mode: "edit", panelId: "panel" } } });
  expect(await chat().send("first", [])).toBe(true);
  const first = vi.mocked(ipc.sendMessage).mock.calls[0][0].runId!;
  expect(vi.mocked(studioRequest).mock.calls[0][1]).not.toHaveProperty("html");
  done(first, null);
  expect(await chat().send("retry", [])).toBe(true);
  const retry = vi.mocked(ipc.sendMessage).mock.calls[1][0].runId!;
  expect(retry).not.toBe(first);
  expect(studioRequest).toHaveBeenCalledTimes(2);
  expect(panel()?.author?.runId).toBe(retry);
  announce(first, "late");
  expect(panel()?.sessionId).toBe("");
  announce(retry, "correct");
  expect(panel()?.sessionId).toBe("correct");
  done(retry, "correct");
});

it("restores a rejected launch, does not drain its queued message and permits a fresh create run", async () => {
  usePluginHubStore.setState({ webChat: {
    ...binding, id: "", revision: "", name: "", author: { panelId: "panel", mode: "create" },
  } });
  vi.mocked(ipc.sendMessage).mockImplementationOnce(async () => {
    chat().queueMessage("later", []);
    throw new Error("not started");
  });
  expect(await chat().send("create", [])).toBe(false);
  expect(chat().drafts[pending]).toBe("create");
  expect(chat().bySession[pending]?.queue.map(item => item.text)).toEqual(["later"]);
  expect(ipc.sendMessage).toHaveBeenCalledOnce();
  const failed = panel()?.author?.runId;
  expect(studioRequest).toHaveBeenCalledWith(workspace.path, {
    action: "webCollab", op: "authorBind", workspaceId: "w", panelId: "panel", runId: failed,
    mode: "create", id: "", revision: "", name: "",
  });
  chat().setDraft(pending, "");
  expect(await chat().send("create", [])).toBe(true);
  const retry = panel()?.author?.runId!;
  expect(retry).not.toBe(failed);
  expect(studioRequest).toHaveBeenCalledTimes(2);
  done(retry, null);
});

it("does not interrupt a pending bind or send a queued message without a native grant", async () => {
  const ready = Promise.withResolvers<null>();
  vi.mocked(studioRequest).mockReturnValueOnce(ready.promise);
  const sending = chat().send("first", []);
  await vi.waitFor(() => expect(studioRequest).toHaveBeenCalledOnce());
  chat().queueMessage("hold", []);
  const item = chat().bySession[pending].queue[0];
  expect(await chat().sendQueuedNow(item.id)).toBe(false);
  expect(ipc.sendMessage).not.toHaveBeenCalled();
  ready.resolve(null);
  expect(await sending).toBe(true);
  expect(chat().bySession[pending].queue).toEqual([item]);
  done(panel()?.author?.runId!, null);
});

it("does not let an unrelated native session reannouncement take over a pending author tab", async () => {
  const other = { ...tab, sessionId: "existing" };
  useChatStore.setState({ openTabs: [other, tab] });
  expect(await chat().send("create", [])).toBe(true);
  const runId = panel()?.author?.runId!;
  handleEngineEvents([{
    engine: "pi", kind: "session", runId: "unrelated", sessionId: "existing", data: "existing", seq: 1,
  }], deps);
  expect(chat().active).toBe(tab);
  expect(chat().openTabs).toEqual([other, tab]);
  expect(panel()?.sessionId).toBe("");
  announce(runId, "mine");
  expect(panel()?.sessionId).toBe("mine");
  done(runId, "mine");
  done("unrelated", "existing");
});

it.each(["web", "secondary", "workspace", "disabled", "not active"])("fails closed for %s", async reason => {
  if (reason === "web") desktop.web = true;
  if (reason === "secondary") desktop.label = "plugin";
  if (reason === "workspace") useChatStore.setState({ workspaces: [{ ...workspace, id: "other" }] });
  if (reason === "disabled") useChatStore.setState({ engines: [] });
  if (reason === "not active") useChatStore.setState({ active: { ...tab, sessionId: "other" } });
  expect(await chat().send("skip", [], undefined, tab)).toBe(false);
  expect(studioRequest).not.toHaveBeenCalled();
  expect(ipc.sendMessage).not.toHaveBeenCalled();
  expect(chat().drafts[pending]).toBe("skip");
});

it.each(["plugin", "other tab", "compact"])("does not grant the panel to %s", async kind => {
  const target = kind === "other tab" ? { ...tab, workspacePath: "/other" } : tab;
  await chat().send("other", [], { onStarted: kind === "plugin" ? vi.fn() : undefined,
    nativeCompact: kind === "compact" }, target);
  expect(studioRequest).not.toHaveBeenCalled();
  expect(panel()).toBe(binding);
  done(vi.mocked(ipc.sendMessage).mock.calls[0][0].runId!, null);
});
