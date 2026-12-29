import { create } from "zustand";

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

interface PluginHubState {
  studioTarget: StudioTarget | null;
  openStudioTarget: (target: StudioTarget) => void;
  /** The center tab exists (page stays mounted, visibility follows `active`). */
  open: boolean;
  /** The hub is the center pane currently in view. */
  active: boolean;
  studioWorkspace?: string;
  studioDraft: { workspacePath: string; text: string } | null;
  openDraft: (workspacePath: string, text: string) => void;
  view: PluginHubView;
  /** Sidebar entry + palette commands: open (or focus) the hub. */
  openHub: (view?: PluginHubView) => void;
  activate: () => void;
  deactivate: () => void;
  close: () => void;
  setView: (view: PluginHubView) => void;
}

export const usePluginHubStore = create<PluginHubState>()((set, get) => ({
  open: false,
  active: false,
  view: "market",
  studioTarget: null,
  openStudioTarget: (target) => set({
    open: true, active: true, view: "studio", studioWorkspace: target.workspacePath,
    studioTarget: target, studioDraft: null,
  }),
  studioDraft: null,
  openDraft: (workspacePath, text) => set({
    open: true, active: true, view: "studio", studioWorkspace: workspacePath, studioTarget: null, studioDraft: { workspacePath, text },
  }),

  // No view argument = keep whatever tab the user left open; a palette
  // command naming a tab switches to it.
  openHub: (view) => set({ open: true, active: true, ...(view ? { view } : {}) }),
  activate: () => set({ active: true }),
  deactivate: () => {
    if (!get().active) return;
    set({ active: false });
  },
  close: () => set({ open: false, active: false, studioDraft: null, studioTarget: null, studioWorkspace: undefined }),
  setView: (view) => set({ view }),
}));
