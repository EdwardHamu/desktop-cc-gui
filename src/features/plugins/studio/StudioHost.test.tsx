import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import "@/lib/i18n";
import { usePluginHubStore } from "../hub/store";
import { StudioHost } from "./StudioHost";

const invoke = vi.hoisted(() => vi.fn(async () => []));
const stop = vi.hoisted(() => vi.fn());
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
    expect(invoke).toHaveBeenCalledExactlyOnceWith("studio_request", { workspacePath: "/b", request: { action: "list" } });
    expect(rootNode.querySelector("textarea")?.value).toBe("incoming");
    expect(usePluginHubStore.getState().studioDraft).toBeNull();
    await act(async () => openDraft("/wsl", "remote"));
    expect(rootNode.querySelector("textarea")).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    close();
    localStorage.clear();
  }
  expect(stop).toHaveBeenCalledOnce();
});
