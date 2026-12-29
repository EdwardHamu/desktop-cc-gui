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
      active: true, view: "studio", studioDraft: { workspacePath: path, text: draft },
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
