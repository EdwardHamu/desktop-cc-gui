import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import "@/lib/i18n";
import { usePluginHubStore } from "../hub/store";
import { StudioHost } from "./StudioHost";

const invoke = vi.hoisted(() => vi.fn(async (_cmd: string, { request }: { request: { action: string } }): Promise<unknown> =>
  request.action === "development" ? { enabled: false, mode: "manual", drafts: [], pending: [] } : [],
));
const stop = vi.hoisted(() => vi.fn());
vi.mock("@/components/dialogs", () => ({
  ModalShell: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
}));
vi.mock("@/lib/transport", () => ({ isWeb: false, invoke, listen: async () => stop }));

it("delivers a reply only to the source workspace, never to the current or a remote workspace", async () => {
  const rootNode = document.createElement("div");
  const root = createRoot(rootNode);
  const make = (path: string) => ({ id: path, path, name: path, sortOrder: null, lastOpenedAt: null, groupId: null });
  const workspaces = [make("/a"), make("/b"), { ...make("/wsl"), meta: { wsl: {} } }];
  const { openDraft, close } = usePluginHubStore.getState();
  try {
    openDraft("/b", "incoming");
    await act(async () => root.render(<StudioHost currentPath="/a" workspaces={workspaces} onCreate={vi.fn()} />));
    expect(invoke.mock.calls).toEqual([
      ["studio_request", { workspacePath: "/b", request: { action: "list" } }],
      ["studio_request", { workspacePath: "/b", request: { action: "development" } }],
    ]);
    expect(rootNode.querySelector("textarea")?.value).toBe("incoming");
    expect(usePluginHubStore.getState().studioDraft).toBeNull();
    await act(async () => openDraft("/wsl", "remote"));
    expect(rootNode.querySelector("textarea")).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    close();
    localStorage.clear();
  }
  expect(stop).toHaveBeenCalledOnce();
});

it("consumes scoped targets, matches both IDs against fresh state, and never approves from chat", async () => {
  const node = document.createElement("div");
  const root = createRoot(node);
  const make = (path: string) => ({ id: path, path, name: path, sortOrder: null, lastOpenedAt: null, groupId: null });
  const { openStudioTarget, close } = usePluginHubStore.getState();
  const target = { workspacePath: "/b", id: "notes" };
  const spec = { id: "notes", name: "Backend name", description: "", fields: [{ key: "title", label: "Title" }], tools: [], view: "table" };
  const item = { id: "notes", spec, revision: "r", summary: "Verified summary", preview: [] };
  const dev = { enabled: true, mode: "manual", drafts: [{ ...item, draftId: "d" }],
    pending: [{ ...item, proposalId: "p", action: "disable" }] };
  invoke.mockClear().mockImplementation(async (_cmd, { request }) => {
    if (request.action === "development") return dev;
    if (request.action === "history") return [];
    return [{ spec, revision: "r", enabled: true, previous: null, rows: [], logs: [] }];
  });
  const dialog = () => node.querySelector('[role="dialog"]');
  try {
    openStudioTarget({ ...target, proposalId: "p" });
    await act(async () => root.render(<StudioHost currentPath="/a" workspaces={[make("/a"), make("/b")]} onCreate={vi.fn()} />));
    expect(usePluginHubStore.getState()).toMatchObject({ studioTarget: null, studioWorkspace: "/b" });
    expect(dialog()?.textContent).toContain("Verified summary");
    await act(async () => openStudioTarget({ ...target, id: "wrong", proposalId: "p" }));
    expect(dialog()).toBeNull();
    expect(node.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => openStudioTarget({ ...target, draftId: "d" }));
    expect(dialog()?.textContent).toContain("Verified summary");
    await act(async () => openStudioTarget({ ...target, history: true }));
    expect(invoke).toHaveBeenLastCalledWith("studio_request", { workspacePath: "/b", request: { action: "history", id: "notes" } });
    await act(async () => openStudioTarget(target));
    expect(dialog()).toBeNull();
    expect(node.textContent).toContain("Backend name");
    await act(async () => openStudioTarget({ ...target, edit: true }));
    expect(JSON.parse(node.querySelector("textarea")!.value)).toEqual(spec);
    await act(async () => openStudioTarget({ ...target, draftId: "d", edit: true }));
    expect(JSON.parse(node.querySelector("textarea")!.value)).toEqual(spec);
    expect(dialog()).toBeNull();
    for (const [, args] of invoke.mock.calls) {
      expect(args).toMatchObject({ workspacePath: "/b" });
      expect(["list", "development", "history"]).toContain(args.request.action);
    }
    expect(invoke.mock.calls.filter(([, args]) => args.request.action === "development")).toHaveLength(7);
    const calls = invoke.mock.calls.length;
    await act(async () => openStudioTarget({ ...target, workspacePath: "/unknown" }));
    expect(usePluginHubStore.getState()).toMatchObject({ studioTarget: null, studioWorkspace: "/unknown" });
    expect(invoke).toHaveBeenCalledTimes(calls);
    expect(node.textContent).not.toContain("Backend name");
  } finally {
    await act(async () => root.unmount());
    close();
    localStorage.removeItem("ccgui.studio.draft.v1:/b");
  }
});
