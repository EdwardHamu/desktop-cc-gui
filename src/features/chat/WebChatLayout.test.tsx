import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePluginHubStore, type WebChatBinding } from "@/features/plugins/hub/store";
import { adoptWebAuthor } from "@/features/plugins/studio/web-chat";
import { WebStudio } from "@/features/plugins/studio/WebStudio";
import i18n from "@/lib/i18n";
import type { SessionMeta } from "@/lib/ipc";
import { WebChatLayout } from "./WebChatLayout";
import { useChatStore } from "./store";
import { EMPTY_SESSION } from "./store/stream";

vi.mock("@/features/plugins/studio/WebAuthorPanel", () => ({
  WebAuthorPanel: ({ binding, onStop }: { binding: WebChatBinding; onStop: () => void }) =>
    <button data-testid="author" data-session={binding.sessionId} onClick={onStop}>Close author</button>,
}));

const page = { id: "page", revision: "r1", name: "Notes", html: "<p>hello</p>" };
vi.mock("@/features/plugins/studio/api", () => ({
  studioRequest: async (_: string, { action, op }: { action: string; op?: string }) => {
    if (op === "authorStop") return null;
    if (action === "webList") return [page];
    if (action === "webRead") return page;
    throw new Error("Unexpected action");
  },
}));

const workspace = { path: "/project", id: "w", name: "Project", groupId: null, sortOrder: null, lastOpenedAt: null };
const pi = { engine: "pi", sessionId: "native", workspacePath: workspace.path };
const session: SessionMeta = {
  ...pi, title: "Original", customTitle: "Chosen", remote: false, filePath: "file", fileSize: 1,
  fileMtimeMs: 1, createdAt: 1, updatedAt: 1, messageCount: 2, pinned: false, preview: "",
};
const key = "pi/native";
const panel = vi.fn((_: ComponentProps<ComponentProps<typeof WebChatLayout>["panel"]>) =>
  <div data-testid="panel" />);
const props = () => panel.mock.calls.at(-1)![0];
const send = vi.fn();
const disconnect = vi.fn();
let resize: () => void;
let width: number;
let root: Root;
let host: HTMLDivElement;

function Harness({ visible = true }: { visible?: boolean }) {
  const active = useChatStore(s => s.active);
  const workspaces = useChatStore(s => s.workspaces);
  const hub = usePluginHubStore(s => s.active);
  return (
    <>
      {hub && <WebStudio active workspacePath={workspace.path} workspaceId={workspace.id} onCreate={vi.fn()} />}
      <WebChatLayout active={active} visible={visible && !hub} workspaces={workspaces} panel={panel}>
        <div data-testid="chat" />
      </WebChatLayout>
    </>
  );
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  width = 1000;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, width, 600));
  vi.stubGlobal("ResizeObserver", class {
    constructor(measure: () => void) { resize = measure; }
    observe() {}
    disconnect = disconnect;
  });
  usePluginHubStore.getState().openHub("studio");
  useChatStore.setState({
    active: null, workspaces: [workspace], openTabs: [], send, drafts: {}, composerAttachments: {},
    engines: [{ id: "pi", enabled: true, available: true, supportsImages: true, permissions: [] }],
    sessions: [
      session, { ...session, sessionId: "another" }, { ...session, engine: "omp" },
      { ...session, sessionId: "other-workspace", workspacePath: "/other" },
      { ...session, sessionId: "remote", remote: true }, { ...session, sessionId: "" },
    ],
    bySession: { [key]: { ...EMPTY_SESSION, messages: [{ role: "user", seq: 1, text: "hi", ts: null }] } },
  });
  await act(async () => root.render(<Harness />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  usePluginHubStore.setState(usePluginHubStore.getInitialState(), true);
  useChatStore.setState(useChatStore.getInitialState(), true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  sessionStorage.clear();
  localStorage.clear();
});

const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === label)!;
const web = () => host.querySelector('[data-testid="panel"]');
const chat = () => host.querySelector('[data-testid="chat"]')!;
const pick = async (index: number, value: string) => {
  const select = host.querySelectorAll("select")[index];
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
};
const click = (label: string) => act(() => button(label).click());

async function start() {
  await pick(0, "page");
  await pick(1, "native");
  click("Collaborate with Pi");
}

it("offers only saved clean pages and local Pi history, activating an unopened session without sending", async () => {
  expect(button("Collaborate with Pi").disabled).toBe(true);
  await pick(0, "page");
  const picker = host.querySelectorAll("select")[1];
  expect([...picker.options].map(option => option.value)).toEqual(["", "native", "another"]);
  expect(button("Collaborate with Pi").disabled).toBe(true);
  await pick(1, "native");
  const field = host.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "dirty");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(button("Collaborate with Pi").disabled).toBe(true);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, page.html);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await pick(1, "native");
  click("Collaborate with Pi");
  expect(useChatStore.getState().active).toEqual(pi);
  expect(useChatStore.getState().openTabs).toEqual([pi]);
  expect(props()).toMatchObject({ workspaceId: "w", workspacePath: "/project", id: "page",
    revision: "r1", name: "Notes", sessionId: "native", sessionTitle: "Chosen" });
  expect(props()).not.toHaveProperty("html");
  expect(useChatStore.getState().drafts).toEqual({});
  expect(send).not.toHaveBeenCalled();
});

it("keeps both views mounted through resize, page-only mode and the narrow drawer", async () => {
  const conversation = chat();
  await start();
  const frame = web();
  expect(frame).not.toBeNull();
  expect(frame?.parentElement?.matches(".relative.chat-glass-surface")).toBe(true);
  expect(conversation.closest(".chat-glass-surface")).toBeNull();
  const divider = host.querySelector('[role="separator"]')!;
  expect(divider.getAttribute("aria-valuenow")).toBe("45");
  act(() => { divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
  expect(divider.getAttribute("aria-valuenow")).toBe("47");
  const captured = vi.fn();
  Object.assign(divider, { setPointerCapture: captured, hasPointerCapture: () => true });
  act(() => {
    divider.dispatchEvent(new MouseEvent("pointerdown", { button: 0, bubbles: true }));
    divider.dispatchEvent(new MouseEvent("pointermove", { clientX: 950, bubbles: true }));
  });
  expect(captured).toHaveBeenCalledOnce();
  expect(divider.getAttribute("aria-valuenow")).toBe("68");
  click("Page only");
  expect(chat().closest(".invisible")).not.toBeNull();
  click("Restore split view");
  expect(chat().closest(".invisible")).toBeNull();
  width = 600;
  act(() => resize());
  expect(host.querySelector('[role="separator"]')).toBeNull();
  expect(chat().closest(".invisible")).not.toBeNull();
  click("Open chat");
  expect(chat().closest(".invisible")).toBeNull();
  expect(web()).toBe(frame);
  click("Hide chat");
  act(() => { expect(props().onDraft("selected")).toBe(true); });
  expect(chat()).toBe(conversation);
  expect(chat().closest(".invisible")).toBeNull();
  expect(web()).toBe(frame);
  act(() => props().onStop());
  expect(web()).toBeNull();
  expect(chat()).toBe(conversation);
  expect(disconnect).toHaveBeenCalled();
  expect(useChatStore.getState().active).toEqual(pi);
});

it("keeps an unindexed author panel mounted and the chosen narrow view through exact run adoption", async () => {
  width = 600;
  const pending = { ...pi, sessionId: null };
  const binding: WebChatBinding = {
    workspacePath: workspace.path, workspaceId: workspace.id, id: "", revision: "", name: "",
    sessionId: "", sessionTitle: "", author: { mode: "create", panelId: "author" },
  };
  await act(async () => {
    useChatStore.setState({ active: pending, openTabs: [pending], sessions: [] });
    usePluginHubStore.setState({ active: false, webChat: binding });
  });
  const author = () => host.querySelector('[data-testid="author"]');
  const frame = author();
  expect(frame).not.toBeNull();
  expect(frame?.parentElement?.matches(".relative.chat-glass-surface")).toBe(true);
  expect(chat().closest(".invisible")).toBeNull();
  expect(send).not.toHaveBeenCalled();
  click("Hide chat");
  act(() => usePluginHubStore.setState({ webChat: {
    ...binding, author: { ...binding.author!, runId: "exact" },
  } }));
  expect(author()).toBe(frame);
  act(() => adoptWebAuthor(useChatStore.getState(), "foreign", "other"));
  expect(usePluginHubStore.getState().webChat?.sessionId).toBe("");
  act(() => {
    adoptWebAuthor(useChatStore.getState(), "exact", pi.sessionId);
    useChatStore.setState({ active: pi, openTabs: [pi] });
  });
  expect(author()).toBe(frame);
  expect(frame?.getAttribute("data-session")).toBe(pi.sessionId);
  expect(chat().closest(".invisible")).not.toBeNull();
  act(() => {
    useChatStore.setState({ active: { ...pi, sessionId: "other" } });
    useChatStore.setState({ active: pi });
  });
  expect(author()).toBeNull();
  expect(usePluginHubStore.getState().webChat).toBeNull();
});

it("prefills only the native key and never replaces existing text or attachments", async () => {
  await start();
  act(() => useChatStore.setState({ drafts: { "pi/another": "mine" },
    composerAttachments: { [key]: { images: ["image"], previews: {}, error: null } } }));
  act(() => { expect(props().onDraft("skip")).toBe(false); });
  expect(useChatStore.getState().drafts).toEqual({ "pi/another": "mine" });
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  act(() => useChatStore.getState().setComposerAttachments(key, null));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  act(() => { expect(props().onDraft("first")).toBe(true); });
  act(() => { expect(props().onDraft("second")).toBe(false); });
  expect(useChatStore.getState().drafts).toEqual({ "pi/another": "mine", [key]: "first" });
  expect(send).not.toHaveBeenCalled();
});

it.each(["visible", "session", "workspace", "remote", "disabled", "stop", "unmount"])(
  "tears down on %s and rejects stale callbacks even after a return", async reason => {
    await start();
    const stale = props();
    act(() => {
      if (reason === "visible") root.render(<Harness visible={false} />);
      if (reason === "unmount") root.render(null);
      if (reason === "session") {
        useChatStore.setState({ active: { ...pi, sessionId: "another" } });
        useChatStore.setState({ active: pi });
      }
      if (reason === "workspace") useChatStore.setState({ workspaces: [{ ...workspace, id: "new" }] });
      if (reason === "remote") useChatStore.setState({ sessions: [{ ...session, remote: true }] });
      if (reason === "disabled") useChatStore.setState({ engines: [] });
      if (reason === "stop") stale.onStop();
    });
    expect(web()).toBeNull();
    expect(usePluginHubStore.getState().webChat).toBeNull();
    act(() => root.render(<Harness />));
    expect(web()).toBeNull();
    act(() => { expect(stale.onDraft("late")).toBe(false); });
    expect(useChatStore.getState().drafts).toEqual({});
  },
);
