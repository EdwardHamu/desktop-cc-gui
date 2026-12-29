import { create } from "zustand";
import { studioRequest } from "../studio/api";

/**
 * Native plugin hub: the center-strip page behind the sidebar's 插件 entry.
 * Open/active follow the mission workbench pattern (single-instance native
 * tab, state kept across tab switches); `view` lets the palette commands
 * land directly on 市场 or 已安装.
 */

export const PLUGIN_HUB_TAB_KEY = "plugin-hub:main";

export type PluginHubView = "market" | "installed" | "studio";

export interface StudioTarget {
  workspacePath: string;
  id: string;
  proposalId?: string;
  draftId?: string;
  history?: boolean;
  edit?: boolean;
}

/** A renderer-only binding: never persist it or carry the page source into chat. */
export interface WebChatBinding {
  workspacePath: string;
  workspaceId: string;
  id: string;
  revision: string;
  name: string;
  /** Native Pi session id, NOT the composer's pi/<id> key. */
  sessionId: string;
  sessionTitle: string;
  /** Direct authoring starts before Pi assigns the native session ID. */
  author?: {
    panelId: string;
    mode: "create" | "edit";
    runId?: string;
    /** Unsaved editor source goes only to the desktop, never the prompt. */
    html?: string;
  };
}

interface PluginHubState {
  webChat: WebChatBinding | null;
  stopWebChat: (binding: WebChatBinding) => void;
  studioTarget: StudioTarget | null;
  openStudioTarget: (target: StudioTarget) => void;
  /** The center tab exists (page stays mounted, visibility follows `active`). */
  open: boolean;
  /** The hub is the center pane currently in view. */
  active: boolean;
  studioWorkspace?: string;
  studioMode: "web" | "data";
  studioDraft: { workspacePath: string; text: string; kind?: "web" } | null;
  openDraft: (workspacePath: string, text: string, kind?: "web") => void;
  view: PluginHubView;
  /** Sidebar entry + palette commands: open (or focus) the hub. */
  openHub: (view?: PluginHubView) => void;
  activate: () => void;
  deactivate: () => void;
  close: () => void;
  setView: (view: PluginHubView) => void;
}

export const usePluginHubStore = create<PluginHubState>()((set, get) => ({
  webChat: null,
  stopWebChat: binding => {
    if (get().webChat === binding) set({ webChat: null });
  },
  open: false,
  active: false,
  view: "market",
  studioMode: "web",
  studioTarget: null,
  openStudioTarget: (target) => set({
    webChat: null,
    open: true, active: true, view: "studio", studioWorkspace: target.workspacePath,
    studioMode: "data", studioTarget: target, studioDraft: null,
  }),
  studioDraft: null,
  openDraft: (workspacePath, text, kind) => set({
    webChat: null,
    open: true, active: true, view: "studio", studioWorkspace: workspacePath,
    studioMode: kind ?? "data", studioTarget: null,
    studioDraft: kind ? { workspacePath, text, kind } : { workspacePath, text },
  }),

  // No view argument = keep whatever tab the user left open; a palette
  // command naming a tab switches to it.
  openHub: (view) => set({ webChat: null, open: true, active: true, ...(view ? { view } : {}) }),
  activate: () => set({ webChat: null, active: true }),
  deactivate: () => {
    if (!get().active) return;
    set({ active: false });
  },
  close: () => set({ open: false, active: false, studioDraft: null, studioTarget: null, studioWorkspace: undefined }),
  setView: (view) => set({ view }),
}));

// Session adoption replaces the binding object but keeps the same panel.
// Closing/switching must revoke even if the lazy panel never mounted.
usePluginHubStore.subscribe(({ webChat }, previous) => {
  const prior = previous.webChat;
  if (!prior?.author || prior.author.panelId === webChat?.author?.panelId) return;
  void studioRequest(prior.workspacePath, {
    action: "webCollab", op: "authorStop", workspaceId: prior.workspaceId,
    panelId: prior.author.panelId,
  }).catch(() => console.warn("[studio] failed to close web authoring"));
});
