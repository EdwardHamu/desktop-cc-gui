import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { MessageRow } from "@/features/chat/components/MessageTimeline";
import { usePluginHubStore } from "../hub/store";
import { StudioHost } from "./StudioHost";

const transport = vi.hoisted(() => ({ web: false, invoke: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => []) }));
vi.mock("@/lib/transport", async (original) => ({
  ...await original<typeof import("@/lib/transport")>(),
  get isWeb() { return transport.web; },
  invoke: transport.invoke,
  listen: async () => () => {},
}));

it("only delivers a finished local reply on explicit click and never auto-applies it", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const draft = JSON.stringify({ id: "notes", name: "笔记", description: "", view: "cards",
    fields: [{ key: "title", label: "标题" }], tools: ["list"] });
  const message = { seq: 2, role: "assistant", ts: null, text: "```ccgui-app\n" + draft + "\n```" };
  const preview = () => [...container.querySelectorAll("button")].filter(b => b.textContent === i18n.t("studioEntry.preview"));
  const path = "/studio-reply";
  const hub = usePluginHubStore.getState();
  try {
    transport.web = true;
    await act(async () => root.render(<MessageRow message={message} workspacePath={path} turnFinal />));
    expect(preview()).toHaveLength(0);
    transport.web = false;
    await act(async () => root.render(
      <>
        <MessageRow message={message} workspacePath="/live" turnLive turnStartSeq={1} turnFinal={false} />
        <MessageRow message={message} workspacePath="/remote" turnFinal sessionRemote />
        <MessageRow message={message} workspacePath={path} turnFinal />
      </>,
    ));
    expect(preview()).toHaveLength(1);
    expect(usePluginHubStore.getState().studioDraft).toBeNull();
    act(() => preview()[0].click());
    expect(usePluginHubStore.getState()).toMatchObject({
      active: true, view: "studio", studioMode: "data", studioDraft: { workspacePath: path, text: draft },
    });
    transport.invoke.mockClear().mockResolvedValueOnce([]).mockResolvedValueOnce({
      enabled: false, mode: "manual", drafts: [], pending: [],
    });
    const workspace = { id: "b", path, name: "B", sortOrder: null, lastOpenedAt: null, groupId: null };
    await act(async () => root.render(<StudioHost workspaces={[workspace]} onCreate={vi.fn()} />));
    expect(container.querySelector("textarea")?.value).toBe(draft);
    expect(transport.invoke.mock.calls).toEqual([
      ["studio_request", { workspacePath: path, request: { action: "list" } }],
      ["studio_request", { workspacePath: path, request: { action: "development" } }],
    ]);
  } finally {
    transport.web = false;
    await act(async () => root.unmount());
    localStorage.removeItem("ccgui.studio.draft.v1:" + path);
    usePluginHubStore.setState(hub);
  }
});

it("imports only a finished local web reply as inert source on explicit click", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const path = "/web-reply";
  const source = '<html><body><main id="web-delivery">网页</main><script>demo()</script></body></html>';
  const message = { seq: 2, role: "assistant", ts: null, text: "说明\n```ccgui-web\n" + source + "\n```\n结束" };
  const buttons = () => [...container.querySelectorAll("button")].filter(b => b.textContent === i18n.t("studioWeb.import"));
  const hub = usePluginHubStore.getState();
  try {
    transport.web = true;
    await act(async () => root.render(<MessageRow message={message} workspacePath={path} turnFinal />));
    expect(buttons()).toHaveLength(0);
    transport.web = false;
    await act(async () => root.render(
      <>
        <MessageRow message={{ ...message, live: true }} workspacePath={path} turnFinal />
        <MessageRow message={message} workspacePath={path} turnLive turnStartSeq={1} turnFinal={false} />
        <MessageRow message={message} workspacePath={path} sessionRemote turnFinal />
        <MessageRow message={message} workspacePath="//server/share" turnFinal />
        <MessageRow message={message} workspacePath={path} turnFinal />
      </>,
    ));
    expect(buttons()).toHaveLength(1);
    expect(container.querySelector("#web-delivery, script, iframe")).toBeNull();
    expect(usePluginHubStore.getState().studioDraft).toBeNull();
    transport.invoke.mockClear();
    act(() => buttons()[0].click());
    expect(transport.invoke).not.toHaveBeenCalled();
    expect(usePluginHubStore.getState()).toMatchObject({
      active: true, view: "studio", studioWorkspace: path, studioMode: "web",
      studioTarget: null, studioDraft: { workspacePath: path, text: source, kind: "web" },
    });
    const workspace = { id: "web", path, name: "Web", sortOrder: null, lastOpenedAt: null, groupId: null };
    transport.invoke.mockResolvedValueOnce([]);
    await act(async () => root.render(
      <StudioHost active currentPath="/other" workspaces={[workspace]} onCreate={vi.fn()} onCreateWeb={vi.fn()} />,
    ));
    expect(container.querySelector("textarea")?.value).toBe(source);
    expect(container.querySelector("#web-delivery, script, iframe")).toBeNull();
    expect(usePluginHubStore.getState().studioDraft).toBeNull();
    expect(transport.invoke.mock.calls).toEqual([
      ["studio_request", { workspacePath: path, request: { action: "webList", workspaceId: "web" } }],
    ]);
  } finally {
    transport.web = false;
    await act(async () => root.unmount());
    sessionStorage.removeItem(`ccgui.studio.web.v1:${JSON.stringify(["web", path])}`);
    usePluginHubStore.setState(hub);
  }
});

it("defaults to web and switches back to data for legacy drafts and targets", () => {
  const hub = usePluginHubStore.getState();
  const workspacePath = "/studio";
  const target = { workspacePath, id: "notes" };
  try {
    expect(usePluginHubStore.getInitialState().studioMode).toBe("web");
    hub.openDraft(workspacePath, "<main/>", "web");
    hub.openStudioTarget(target);
    expect(usePluginHubStore.getState()).toMatchObject({ studioMode: "data", studioTarget: target, studioDraft: null });
    hub.openDraft(workspacePath, "<main/>", "web");
    expect(usePluginHubStore.getState()).toMatchObject({ studioMode: "web", studioTarget: null });
    hub.openDraft(workspacePath, "{}");
    expect(usePluginHubStore.getState().studioMode).toBe("data");
    expect(usePluginHubStore.getState().studioDraft).toStrictEqual({ workspacePath, text: "{}" });
  } finally {
    usePluginHubStore.setState(hub);
  }
});
